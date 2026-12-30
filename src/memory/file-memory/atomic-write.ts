// Keep the memory-store API stable while sharing the same durable write
// policy with settings, sessions, agents, and MCP.
export { writeFileAtomic } from '../../runtime/data-write.js';
