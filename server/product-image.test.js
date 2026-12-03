import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeProductImageName } from '../lib/product-image.js';

test('product image proxy only accepts numeric asset names', () => {
  assert.equal(normalizeProductImageName('325_E.png'), '00000325_E.png');
  assert.equal(normalizeProductImageName('00000325_E.PNG'), '00000325_E.png');
  assert.equal(normalizeProductImageName('../../etc/passwd'), null);
  assert.equal(normalizeProductImageName('PAS054_E.png'), null);
  assert.equal(normalizeProductImageName(undefined), null);
  assert.equal(normalizeProductImageName(['00000325_E.png']), null);
});
