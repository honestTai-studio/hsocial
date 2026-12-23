## Summary / 变更说明

<!-- Briefly describe what this PR changes and why. -->

## Type of Change / 变更类型

- [ ] Bug fix / 缺陷修复
- [ ] New feature / 新功能
- [ ] Documentation / 文档更新
- [ ] Refactor / 重构或性能优化

## Verification / 验收自检

- [ ] `npm run gen:capabilities` (if registry/capabilities changed)
- [ ] `npm run typecheck && npm run build`
- [ ] `npm test`
- [ ] `node scripts/smoke.mjs`
- [ ] Desktop checks (`npm --prefix desktop run typecheck && build:ui && test` & `pack-runtime --verify-only`), if `desktop/` was modified
- [ ] Confirmed zero hardcoded proprietary platform code and zero secret leaks (see `AGENTS.md` & `SECURITY.md`)
- [ ] Updated bilingual docs (`docs/en/` and `docs/zh-CN/`), if user-facing behavior changed
