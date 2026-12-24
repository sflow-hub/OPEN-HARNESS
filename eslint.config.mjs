import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores(['.next/**', 'out/**', 'build/**', 'dist/**', 'target/**', '.open-harness*/**', 'src-tauri/target/**', 'src-tauri/resources/**', 'runtime/runner.mjs', 'next-env.d.ts']),
]);

export default eslintConfig;
