# Literacy

- Keep the first workspace easy to use without setup. Check isolation between workspaces whenever a change touches access, search, storage, live editing or agent tools.
- Enforce permissions on the server for browsers, agents and live connections.
- Keep the public demo disposable and private: each visitor gets a sandbox of their own that is deleted when the session ends. Keep it on a database of its own, with publishing, uploads, imports and invitations off.
- Preserve right-to-left editing and mixed-direction text.
- Use synthetic examples and local test services. Keep credentials, personal data and generated reports out of Git.
- Run npm run typecheck, npm run build and the relevant tests. Report skipped checks.
