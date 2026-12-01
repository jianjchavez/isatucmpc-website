// Vite ?raw imports (file text as a string), used by tests that read config files.
declare module '*?raw' {
  const text: string;
  export default text;
}
