export const SIZE = 256;
export const LODS = [128, 64, 32] as const; // segments per side
export interface Request { seed: number; cx: number; cz: number; lod: number }
export interface Result extends Request { position: Float32Array; normal: Float32Array; color: Float32Array; road: Float32Array }

export const count = (n: number) => (n + 1) * (n + 1) + 4 * (n + 1); // grid + skirts
export const edgeIndex = (n: number, side: number, t: number) =>
  side === 0 ? t : side === 1 ? n * (n + 1) + t : side === 2 ? t * (n + 1) : t * (n + 1) + n;
