import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { EOL } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { learnedDocument } from '../../dist/guides/document.js';
import { GuideLibrary } from '../../dist/storage/guides.js';

const { OMU_TEST_EXPORT_GUIDES: output, OMU_TEST_IMPORT_GUIDES: input, OMU_TEST_GUIDE_PRODUCER: from } = process.env;
const owner = { subject: 'test', permissions: ['guides:write', 'guides:read'], devices: ['*'] };

for (const platform of ['android', 'ios', 'harmony']) {
  test(platform + ' SKILL.md preserves UTF-8 and platform scope across desktop hosts', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const library = new GuideLibrary(db);
    const draft = host => learnedDocument([
      '---', 'name: 搜索联系人', 'description: Look up a contact', '---',
      '根据当前界面的搜索框定位联系人。', 'Host ' + host, '',
    ].join('\n'), platform).markdown;
    if (output) {
      const folder = join(output, platform);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'SKILL.md'), draft(process.platform).replaceAll('\n', EOL), { flag: 'wx' });
    }
    const source = input ? await readFile(join(input, platform, 'SKILL.md'), 'utf8')
      : '\uFEFF' + draft(process.platform).replaceAll('\n', '\r\n');
    library.save(owner, source);
    const match = library.forChat(owner, platform, '搜索联系人');
    assert.equal(match.markdown, draft(input ? from : process.platform));
    assert.equal(library.forChat(owner, platform === 'ios' ? 'android' : 'ios', '搜索联系人'), undefined);
  });
}
