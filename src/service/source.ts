import { randomUUID } from 'node:crypto';
import type { Store } from './store';

export type SourceRotation = {
  oldId: string;
  newId: string;
  generation: number;
  anchors: string[];
  projects: string[];
};

/** Stable host identifiers namespace every metric row and cursor. */
export class SourceState {
  private id: string;
  private generation: number;
  private anchors: string[];
  private projectIds: string[];
  changed = false;
  private readsBlocked = false;

  constructor(private store: Store) {
    this.id = store.getMeta('source_id') ?? randomUUID();
    store.setMeta('source_id', this.id);
    this.generation = Number(store.getMeta('source_generation') ?? '0') + 1;
    store.setMeta('source_generation', String(this.generation));
    // A restart/resolution creates a new generation: invalidate every panel cursor.
    store.bumpAggregate('global');
    this.anchors = JSON.parse(store.getMeta('source_anchors') ?? '[]') as string[];
    this.projectIds = JSON.parse(store.getMeta('source_projects') ?? '[]') as string[];
    const row = store.db.prepare('SELECT source_id FROM sources WHERE source_id=?').get(this.id);
    if (!row) {
      store.db.prepare('INSERT INTO sources(source_id,fingerprint,anchors_json,project_ids_json,generation,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?)')
        .run(this.id, 'stable-ids', JSON.stringify(this.anchors), JSON.stringify(this.projectIds), this.generation, Date.now(), Date.now());
    }
  }

  get sourceId(): string { return this.id; }
  get generationValue(): number { return this.generation; }
  get stableAnchors(): string[] { return [...this.anchors]; }
  get stableProjects(): string[] { return [...this.projectIds]; }

  capture(): number { return this.generation; }
  isValid(generation: number): boolean { return generation === this.generation; }
  get readBlocked(): boolean { return this.readsBlocked; }

  /** Permission failure: stop every OpenCode read path and invalidate in-flight work. */
  blockReads(): void {
    this.readsBlocked = true;
    this.bump();
  }

  bump(): number {
    this.generation += 1;
    this.changed = true;
    this.store.setMeta('source_generation', String(this.generation));
    this.store.bumpAggregate('global'); // source switches invalidate every panel cursor
    this.store.db.prepare('UPDATE sources SET generation=?, last_seen_at=? WHERE source_id=?')
      .run(this.generation, Date.now(), this.id);
    return this.generation;
  }

  /**
   * Rotate to a brand-new namespace. Old rows, jobs and chains stay in their
   * old namespace and can never be resumed under the new source.
   */
  rotate(sessionIds: string[], projectIds: string[]): SourceRotation {
    const oldId = this.id;
    const newId = randomUUID();
    const anchors = [...new Set(sessionIds)].sort().slice(0, 8);
    const projects = [...new Set(projectIds)].sort();
    const generation = this.generation + 1;
    this.store.rotateSource(oldId, newId, anchors, projects, generation);
    this.id = newId;
    this.generation = generation;
    this.anchors = anchors;
    this.projectIds = projects;
    this.changed = true;
    return { oldId, newId, generation, anchors, projects };
  }

  /**
   * Record the host's stable identity. Returns true when the identity no longer
   * matches the current namespace (project mismatch or ambiguous/overlapping
   * anchors), in which case a new source namespace has been created.
   */
  registerStable(sessionIds: string[], projectIds: string[]): boolean {
    const ids = [...new Set(sessionIds)].filter((id) => !!id);
    const projects = [...new Set(projectIds)].sort();
    if (this.anchors.length === 0) {
      if (ids.length === 0) return false;
      this.anchors = [...ids].sort().slice(0, 8);
      this.projectIds = projects;
      this.store.setMeta('source_anchors', JSON.stringify(this.anchors));
      this.store.setMeta('source_projects', JSON.stringify(this.projectIds));
      this.store.db.prepare('UPDATE sources SET anchors_json=?, project_ids_json=?, last_seen_at=? WHERE source_id=?')
        .run(JSON.stringify(this.anchors), JSON.stringify(this.projectIds), Date.now(), this.id);
      return false;
    }
    const stable = ids.filter((id) => this.anchors.includes(id));
    const projectMismatch = JSON.stringify(projects) !== JSON.stringify(this.projectIds);
    // Ambiguity: no known anchor survived, or only one of several survived.
    const ambiguous = stable.length === 0 || (this.anchors.length > 1 && stable.length < 2);
    if (projectMismatch || ambiguous) {
      this.rotate(ids, projects);
      return true;
    }
    return false;
  }
}
