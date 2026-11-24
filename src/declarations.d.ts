/// <reference types="@electron-forge/plugin-vite/forge-vite-env" />
declare module '*.css';

interface Window {
  api: import('./shared/types').RendererApi;
}

// Vite bundles `?worker` imports as a web worker from the app itself.
declare module '*?worker' {
  const WorkerFactory: new () => Worker;
  export default WorkerFactory;
}
