import { after } from 'node:test';

/**
 * The PTCP session's timers are unref()'d, as a real UDP socket keeps the process alive. Tests
 * that run a session over an in-memory link have no such handle, and Node 22 ends a test file
 * once only unref'd timers are left, cancelling whatever is still waiting on a retransmission.
 * Importing this file holds the event loop open until the file's tests are done.
 */
const alive = setInterval(() => {}, 1000);
after(() => clearInterval(alive));
