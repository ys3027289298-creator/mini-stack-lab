// 重新生成默认值指纹基线 config/defaults.pin.json。
// 目录里的默认值或安全元数据有意变更后运行：node config/scripts/update-pin.mjs
// 生成的基线应当随变更一起进入评审；CI 用 verifyPinRecord 比对，意外改默认会失败。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRegistry, CATALOG_SPECS } from '../src/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pinPath = join(here, '..', 'defaults.pin.json');

const registry = createRegistry(CATALOG_SPECS);
registry.assertCompliant();

const pin = {
  version: 1,
  algorithm: 'sha256',
  fingerprint: registry.fingerprint(),
  pins: registry.pins(),
};
writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`, 'utf8');
console.log(`wrote ${pinPath}`);
console.log(`fingerprint ${pin.fingerprint}`);
console.log(`keys ${Object.keys(pin.pins).length}`);
