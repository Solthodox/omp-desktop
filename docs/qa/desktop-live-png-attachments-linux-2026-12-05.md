# desktop-live-png-attachments — Linux maintainer report

- **Received:** 2026-12-05 UTC. Reporter: repository maintainer `Solthodox`. The assistant transcribed the maintainer's report; it did **not** operate their installed app or witness each final checklist action.
- **Scope promoted:** Linux x86_64 0.8.0 current-session PNG input in [PR #33](https://github.com/Solthodox/omp-desktop/pull/33), head `2fb5d64ec8fe1afb88b161aefe859c6cdd2fafe3`, merged as `0b60056df0e05e6f4702ed1087c1b96c8e578205`. The recipe targeted installed OMP 19.4.4, a disposable project and a local vision-capable provider; the tester did not supply a package digest or final fixture profile/model details.
- **Not covered:** JPEG, generated images, re-opening persisted image attachments, full conversation/tool/approval parity, other operating systems or later builds. `desktop-input-images` and `desktop-output-images` remain `Not working`.

## Scripted acceptance

[Feature CI](https://github.com/Solthodox/omp-desktop/actions/runs/47575271555) passed parity checks. At the feature revision, local `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" npm test` passed **28/28** including a real installed-OMP image turn and Electron UI. `python3 -B scripts/check_parity.py` passed (388 rows, six then Working, 59 docs pages). `npm run package:linux && npm run test:package-linux` built and inspected the 0.8.0 Debian package. An isolated packaged-window check showed two distinct fixture thumbnails, North at full size, South removed before sending, one sent North tile and `RECEIVED_IMAGES:1`. The local provider's persisted normalized image bytes were compared with the OMP session, not assumed identical to the input PNG's original encoding. These are automated observations, not human acceptance. CI did not run the optional real-OMP/Electron test.

## Human acceptance

The maintainer supplied an in-app screenshot of a sent 1920×1080 PNG and a content-aware response from their actual vision model. The private image and prompt were not copied into this repository. That screenshot demonstrates a current-window attachment tile and successful image-aware response; it does **not** independently demonstrate North/South fixture pixels, removal, paste/drop, invalid-file refusal or after-reopen hydration.

After being asked to complete the remaining scoped checklist (distinct North/South fixtures, full-size transparency, remove one before sending, the local provider's `RECEIVED_IMAGES:1`, picker/paste/drop and invalid PNG refusal), the maintainer replied **“its passing, merge and mark as working.”** This is a maintainer-reported pass of that checklist, not an assistant-observed per-step transcript. No package digest, fixture port, screenshots of each control or exact local-provider output were supplied. Sign-off applies only to the Linux 0.8.0 current-session PNG slice.
