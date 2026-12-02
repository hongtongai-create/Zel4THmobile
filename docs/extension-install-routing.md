# Extension install and host routing

Fix for the operator's reported issues: installing skills from a ClawHub listing, checking loaded extensions without chatting, and the Vivo gateway SSH-ing back into itself.

- Board drawer → Extensions: paste a canonical skill URL (or an existing registry name), press Install, approve in the existing approval sheet. The authenticated gateway performs the installation and broadcasts the updated extension list. No model call is needed.
- ClawHub skill imports use the public version/file API, verify the publisher and exact file checksums, and copy UTF-8 files without executing hooks. Unknown, warned or suspicious scan status is blocked. Existing local skill folders are not overwritten. OpenClaw-specific plugins/hooks are not native Zel4THmobile plugins. Native registry remains supported for skills, plugins and stdio MCP. Live ClawHub downloads and GitHub-backed handoff packages may have different availability; unsupported/binary bundles fail explicitly.
- The shared shell plugin resolves its own host/account before invoking a tool. Local host tools run directly via sh, retaining the existing per-agent plugin and tool allowlists, command guardrails and tool names. A different target still uses SSH. If automatic identity checks cannot match a host, an operator may set ZEL4TH_LOCAL_TARGET to the correct target prefix (for example vivo); a different configured login account is never silently mapped to the local process. No remote connection is attempted for confirmed local tool execution. The guardrails are not a shell sandbox.
- Skills include their applicability description and are presented to the model automatically when allowed by the profile. Selection remains model-dependent; a skill is instructions, not an executable tool. Existing explicit agent allowlists are not widened.
- Hidden support folders such as .shared are no longer counted as installed plugins.

## Evidence (isolated checkout, base 6a1eec5)
- Typecheck/build, browser JS syntax, existing gateway smoke and extension smoke PASS.
- scripts/smoke-extension-routing.mjs: direct local run/read/write, unchanged remote routing, permission/account boundaries, ClawHub pinned-file verification/negative cases, authenticated WS install request → approval → reload → updated agents.state using mocked public API payloads. No online model used.
- Physical Vivo: streamed new shared module via SSH for isolated read-only execution, not installed. Returned local gateway shell (no SSH), exit 0, local runtime user and Vivo manufacturer. Existing production runtime unchanged.
- Public metadata for pskoett/self-improving-agent v4.0.5: aggregate clean but hasWarnings=true, SkillSpector recommendation DO_NOT_INSTALL. Importer refuses it. The skill also declares OpenClaw-specific integration. No third-party skill was installed on the live device.
- Mobile browser UI, actual production deployment and live model skill selection remain not verified.

Revert this source change to restore prior behavior; no database/session schema changes. Installed skills are operator-managed data and are not removed automatically by code rollback.
