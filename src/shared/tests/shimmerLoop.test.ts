import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { test } from 'vitest';

/**
 * The shimmer's background repeats every `size` text widths (size = its
 * background-size / 100%). Moving background-position by p% shifts it by
 * p/100 * (1 - size) widths. A loop that does not shift it by a whole number
 * of repeats makes the highlight jump when the animation starts over.
 */

const root = path.resolve(__dirname, '../../..');
// Read as text: the config is CommonJS inside an ESM package, so only
// Tailwind's own loader can import it.
const config = readFileSync(path.join(root, 'tailwind.config.js'), 'utf8');

test('the shimmer loop shifts its background by whole repeats', () => {
  const source = readFileSync(path.join(root, 'src/shared/ui/Shimmer.tsx'), 'utf8');
  const sizeMatch = source.match(/bg-\[length:(\d+(?:\.\d+)?)%_100%\]/);
  assert.ok(sizeMatch, 'Shimmer sets its background size');
  const size = Number(sizeMatch[1]) / 100;

  const frames = config.match(/shimmer:\s*\{\s*'0%':\s*\{\s*backgroundPosition:\s*'(-?[\d.]+)% 0'\s*\},\s*'100%':\s*\{\s*backgroundPosition:\s*'(-?[\d.]+)% 0'/);
  assert.ok(frames, 'tailwind.config.js defines the shimmer keyframes');
  const shift = (Number(frames[2]) - Number(frames[1])) / 100 * (1 - size);
  const repeats = Math.abs(shift) / size;

  assert.ok(Math.abs(repeats - Math.round(repeats)) < 0.01, `the loop moves ${repeats.toFixed(3)} repeats, not a whole number`);
  assert.ok(Math.round(repeats) >= 1, 'the highlight moves at all');
});
