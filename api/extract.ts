import { handleVercelExtractEndpoint } from './_extractService.js';
import type { NodeReqLike, NodeResLike } from './_aiService.js';

export default async function handler(req: NodeReqLike, res: NodeResLike) {
  await handleVercelExtractEndpoint(req, res);
}
