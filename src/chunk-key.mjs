import { chunkAt, chunkKey } from './generator.mjs';

/** 根据世界坐标返回所属区块的键。 */
export const keyAt = p => { const c = chunkAt(p.x, p.y); return chunkKey(c.cx, c.cy); };
