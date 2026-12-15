export type HistoryFilter = {
  owner?: string;
  devices?: string[];
  deviceId?: string;
  before?: [string, string];
  limit?: number;
};

// Keep access predicates in the same query as the cursor and LIMIT. All values
// (including the permitted device set) are bound, never interpolated into SQL.
export class HistoryQuery {
  private readonly predicates: string[] = [];
  private readonly parameters: string[] = [];

  private readonly created: 'createdAt' | 'created_at';

  constructor(private readonly filter: HistoryFilter, table: 'runs' | 'conversations' | 'scripts') {
    this.created = table === 'runs' ? 'createdAt' : 'created_at';
    const device = table === 'runs' ? 'deviceId' : 'device_id';
    if (filter.owner !== undefined) this.add('owner=?', filter.owner);
    if (filter.deviceId) this.add(device + '=?', filter.deviceId);
    if (filter.devices) this.add(device + ' IN (SELECT value FROM json_each(?))', JSON.stringify(filter.devices));
    if (filter.before) this.add('(' + this.created + ',id) < (?,?)', ...filter.before);
  }

  add(sql: string, ...args: string[]) {
    this.predicates.push(sql);
    this.parameters.push(...args);
  }

  get sql() {
    const where = this.predicates.length ? 'WHERE ' + this.predicates.join(' AND ') : '';
    return where + ' ORDER BY ' + this.created + ' DESC,id DESC LIMIT ?';
  }

  get values() {
    return [...this.parameters, this.filter.limit ?? -1];
  }
}
