import { SimplexNoise } from 'three/examples/jsm/math/SimplexNoise.js';

export function hash(seed: number, a: number, b: number, c = 0): number {
  let h = seed ^ Math.imul(a, 374761393) ^ Math.imul(b, 668265263) ^ Math.imul(c, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function createTerrain(seed: number): (x: number, z: number) => number {
  let i = 0;
  const simplex = new SimplexNoise({ random: () => hash(seed, i++, 91) });
  return (x, z) => simplex.noise(x / 900, z / 900) * 7 + simplex.noise(x / 260, z / 260) * 1.2;
}
