// Standalone fake Instagram Graph API + OAuth for clicking through a local instance.
import { startMockGraph } from '../server/test/mock-graph.js';
const port = Number(process.env.MOCK_PORT ?? 4100);
const m = await startMockGraph(port);
console.log('mock graph on', m.url);
