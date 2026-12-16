/** The part of node:async_hooks the storefront uses (available in Workers with the nodejs_compat flag). */
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R
    getStore(): T | undefined
  }
}
