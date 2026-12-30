// 仅为 npx tsc -p . 提供最小 Node 类型声明；worker 实际运行在 Orca 的 Node 进程中，无需安装 @types/node。
declare const process: {
  env: Record<string, string | undefined>
  once(event: 'exit', listener: () => void): void
}

declare module 'node:fs' {
  export function mkdtempSync(prefix: string): string
  export function writeFileSync(path: string, data: string, encoding?: 'utf8'): void
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...parts: string[]): string
}
