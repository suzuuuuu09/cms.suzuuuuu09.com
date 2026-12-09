/// <reference types="vite-plus/client" />

// The shared preview stylesheet is exposed as a bare subpath without a type
// condition, which the `*.css` wildcard from vite-plus/client does not cover.
declare module "@suzuuuuu09/portfolio-core/styles";
