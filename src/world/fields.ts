import { hash } from '../core/noise';

// 0 golden wheat, 1 unripe wheat, 2 stubble, 3 plowed, 4 sunflowers
export function fieldAt(seed: number, x: number, z: number): number {
  return Math.floor(hash(seed, Math.floor((x + Math.sin(z / 170) * 40) / 224), Math.floor((z + Math.sin(x / 210) * 40) / 192), 7) * 5);
}
