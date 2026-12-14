// Bun 1.3.x on Windows never services unref'd timers or an unref'd child's exit event when they are
// the only pending work, so `bun test` hangs and even ignores --timeout. The SDK unrefs its expiry
// timers and external child handles on purpose, so keep the event loop referenced while tests run.
// Bun exits the test process itself once the run finishes, so the interval never delays shutdown.
if (process.platform === 'win32') setInterval(() => {}, 2 ** 30)
