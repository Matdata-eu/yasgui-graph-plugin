
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const postcss = require('postcss');
const postcssImport = require('postcss-import');
const cssnano = require('cssnano');

const production = process.env.NODE_ENV === 'production';

// CSS Plugin for esbuild
const cssPlugin = {
  name: 'css',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async (args) => {
      const css = fs.readFileSync(args.path, 'utf8');
      
      // Process CSS with PostCSS
      const result = await postcss([
        postcssImport(),
        ...(production ? [cssnano()] : [])
      ]).process(css, { from: args.path });
      
      return {
        contents: result.css,
        loader: 'css',
      };
    });
  },
};

// Build configuration
const buildConfigs = [
  // ES Module (for bundlers like webpack, vite, rollup)
  {
    entryPoints: ['src/index.ts'],
    bundle: true,
    minify: false,
    sourcemap: true,
    target: ['es2018'],
    format: 'esm',
    outfile: 'dist/yasgui-graph-plugin.esm.js',
    external: [], 
    loader: {
      '.js': 'js',
    },
    plugins: [cssPlugin],
  },
  // CommonJS (for Node.js)
  {
    entryPoints: ['src/index.ts'],
    bundle: true,
    minify: false,
    sourcemap: true,
    target: ['es2018'],
    format: 'cjs',
    outfile: 'dist/yasgui-graph-plugin.cjs.js',
    external: [], 
    loader: {
      '.js': 'js',
    },
    plugins: [cssPlugin],
  },
  // IIFE (for browsers via unpkg.com and script tags)
  {
    entryPoints: ['src/index.ts'],
    bundle: true,
    minify: true,
    sourcemap: true,
    target: ['es2018'],
    format: 'iife',
    globalName: 'GraphPlugin',
    outfile: 'dist/yasgui-graph-plugin.min.js',
    external: [],
    loader: {
      '.js': 'js',
    },
    plugins: [cssPlugin],
  },
];

const { execFileSync } = require('child_process');

/** Emit real type declarations (dist/types) and point dist/index.d.ts at them */
function buildTypes() {
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.types.json'], {
    stdio: 'inherit',
  });
  // Stylesheet imports mean nothing to type users and would not resolve from dist/types
  const typesDir = path.join(__dirname, 'dist', 'types');
  for (const file of fs.readdirSync(typesDir)) {
    if (!file.endsWith('.d.ts')) continue;
    const full = path.join(typesDir, file);
    const text = fs.readFileSync(full, 'utf8');
    const stripped = text.replace(/^import ['"][^'"]+\.css['"];\r?\n/gm, '');
    if (stripped !== text) fs.writeFileSync(full, stripped);
  }
}

// Entry of the type declarations (package.json "types")
const typeDeclaration = `export { default } from './types/index';
export * from './types/index';
`;

// Build all formats
Promise.all(buildConfigs.map(config => esbuild.build(config)))
  .then(() => {
    // Create TypeScript declaration file
    const distDir = path.join(__dirname, 'dist');
    if (!fs.existsSync(distDir)) {
      fs.mkdirSync(distDir, { recursive: true });
    }

    // Build CSS bundle
    const cssContent = fs.readFileSync('styles/index.css', 'utf8');
    return postcss([
      postcssImport(),
      ...(production ? [cssnano()] : [])
    ]).process(cssContent, { from: 'styles/index.css' })
      .then((cssResult) => {
        fs.writeFileSync('dist/yasgui-graph-plugin.css', cssResult.css);
        buildTypes();
        fs.writeFileSync(path.join(distDir, 'index.d.ts'), typeDeclaration);

        console.log('✅ Build complete:');
        console.log('   - dist/yasgui-graph-plugin.esm.js (ES Module for bundlers)');
        console.log('   - dist/yasgui-graph-plugin.cjs.js (CommonJS for Node.js)');
        console.log('   - dist/yasgui-graph-plugin.min.js (IIFE for browsers/unpkg)');
        console.log('   - dist/yasgui-graph-plugin.css (Bundled CSS)');
        console.log('   - dist/index.d.ts + dist/types (TypeScript declarations)');
      });
  })
  .catch((err) => {
    console.error('❌ Build failed:', err);
    process.exit(1);
  });

