/**
 * Test double for socket.io-client.
 *
 * `lib/socket.ts` only needs `io()` to hand back an object with the Socket
 * surface it uses (on / connect / disconnect / removeAllListeners). The test
 * installs `global.__eventhubSocketIo` and inspects what it was called with.
 */
const io = (...args) => global.__eventhubSocketIo(...args);

module.exports = { io };
