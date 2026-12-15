/**
 * Named values shared by the mock noisy server and the tests that talk to it.
 *
 * Kept separate from `mockNoisyServer.ts` because importing that module starts the server.
 */

export const MOCK_SERVER_NAME = 'mock-noisy-server';
export const MOCK_SERVER_VERSION = '0.0.1';
/** Written to stderr as soon as the server module starts, before it answers any request. */
export const MOCK_READY_MARKER = '[mock-noisy-server] ready';
export const MOCK_TOOL_NAMES = ['echo', 'fail', 'noisy_list'] as const;
