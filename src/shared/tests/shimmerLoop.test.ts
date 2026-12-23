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

// The keyframes are rounded to a few decimals (166.667% is off by about
// 0.000004 repeats); anything coarser shows as a jump at the restart.
const WHOLE_REPEAT_TOLERANCE = 0.00001;

/** How many background repeats a loop from `from`% to `to`% moves, and how far that is from whole. */
function loopRepeats(from: number, to: number, size: number) {
  const repeats = Math.abs((to - from) / 100 * (1 - size)) / size;
  return { repeats, offWhole: Math.abs(repeats - Math.round(repeats)) };
}

test('the whole-repeat check catches endpoints rounded too far', () => {
  // ±167% moves 2.004 repeats: the restart lands 0.01 text widths off.
  assert.ok(loopRepeats(167, -167, 2.5).offWhole >= WHOLE_REPEAT_TOLERANCE);
  assert.ok(loopRepeats(200, -200, 2.5).offWhole >= WHOLE_REPEAT_TOLERANCE);
});

test('the shimmer loop shifts its background by whole repeats', () => {
  const source = readFileSync(path.join(root, 'src/shared/ui/Shimmer.tsx'), 'utf8');
  const sizeMatch = source.match(/bg-\[length:(\d+(?:\.\d+)?)%_100%\]/);
  assert.ok(sizeMatch, 'Shimmer sets its background size');
  const size = Number(sizeMatch[1]) / 100;

  const frames = config.match(/shimmer:\s*\{\s*'0%':\s*\{\s*backgroundPosition:\s*'(-?[\d.]+)% 0'\s*\},\s*'100%':\s*\{\s*backgroundPosition:\s*'(-?[\d.]+)% 0'/);
  assert.ok(frames, 'tailwind.config.js defines the shimmer keyframes');
  const { repeats, offWhole } = loopRepeats(Number(frames[1]), Number(frames[2]), size);

  assert.ok(offWhole < WHOLE_REPEAT_TOLERANCE, `the loop moves ${repeats.toFixed(6)} repeats, not a whole number`);
  assert.ok(Math.round(repeats) >= 1, 'the highlight moves at all');
});
