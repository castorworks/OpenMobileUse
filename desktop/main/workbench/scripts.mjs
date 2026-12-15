import { listItems } from './requests.mjs';
export { listItems };

const scriptPath = (id) => '/api/scripts/' + encodeURIComponent(id);

export class ScriptLibrary {
  constructor(api, signal) {
    this.api = api;
    this.signal = signal;
  }

  async list(includeArchived, includeSkills = false) {
    const scripts = listItems(this.api, '/api/scripts', {
      query: includeArchived ? { includeArchived: 'true' } : {}, signal: this.signal,
    });
    if (!includeSkills) return scripts;
    const skills = listItems(this.api, '/api/skills', { signal: this.signal }).catch(error => {
      // Older services and credentials scoped to scripts still have a usable library.
      if (error.status === 404 || error.status === 403) return [];
      throw error;
    });
    const [saved, available] = await Promise.all([scripts, skills]);
    return saved.concat(available.map(({ id, title, version, platforms, parameters }) => ({
      id, title, version, platforms, source: 'skill', ...(parameters !== undefined && { parameters }),
    })));
  }

  create(body) {
    return this.api.json('/api/scripts', { method: 'POST', body, signal: this.signal });
  }

  async entry(id) {
    const response = await this.api.request(scriptPath(id), { signal: this.signal });
    const revision = response.headers.get('etag');
    if (!revision) throw Error('API_INVALID_RESPONSE');
    return { ...(await response.json()), revision };
  }

  async patch(id, body, revision) {
    const expected = revision ?? (await this.entry(id)).revision;
    return this.api.json(scriptPath(id), {
      method: 'PATCH', body, headers: { 'If-Match': expected }, signal: this.signal,
    });
  }

  async export(id) {
    const path = scriptPath(id);
    const [entry, script] = await Promise.all([
      this.api.json(path, { signal: this.signal }),
      this.api.json(path + '/content', { signal: this.signal }),
    ]);
    return { title: entry.title, script };
  }
}
