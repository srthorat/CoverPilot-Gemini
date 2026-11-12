// This build is a demo: it works on the bundled sample documents only. The code that reads a file the
// customer picks (blur-first ID reading, PDF review) is kept and tested, but its controls are hidden
// unless the image is built with NEXT_PUBLIC_ALLOW_OWN_FILES=true.
export const ALLOW_OWN_FILES = process.env.NEXT_PUBLIC_ALLOW_OWN_FILES === 'true';

// Which provider the build is labelled for in the browser (model names in captions). The server decides what is
// actually called (MODEL_PROVIDER); set NEXT_PUBLIC_MODEL_PROVIDER to the same value at build time.
export const MODEL_PROVIDER_PUBLIC: 'meta' | 'vertex' = process.env.NEXT_PUBLIC_MODEL_PROVIDER === 'vertex' ? 'vertex' : 'meta';
