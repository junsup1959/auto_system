import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // phase0/는 별도 npm 프로젝트라 넣지 않는다.
    include: ['{apps,packages}/*/test/**/*.test.ts'],
  },
})
