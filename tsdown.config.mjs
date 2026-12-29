import { defineConfig } from 'tsdown'

export default defineConfig({
  dts: {
    tsgo: true,
  },
  exports: false,
  // A project that links this folder keeps reading `dist` during a build.
  clean: false,
  // ...config options
})
