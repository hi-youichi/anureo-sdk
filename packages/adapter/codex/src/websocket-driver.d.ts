declare module 'websocket-driver' {
  import type { EventEmitter } from 'node:events'

  interface Driver extends EventEmitter {
    readonly io: EventEmitter
    start(): boolean
    parse(data: Buffer): void
    text(message: string): boolean
  }

  const driver: {
    client(url: string, options?: { maxLength?: number }): Driver
    server(options?: { maxLength?: number }): Driver
  }
  export default driver
}
