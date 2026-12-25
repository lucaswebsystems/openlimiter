# Release checklist

Release npm first, desktop second and the public site last. This order also applies to betas. The desktop launches `npx openlimiter@<desktop version>`. Each registry write, remote push, GitHub publication and site deployment needs separate owner approval.

## One time setup

1. Open [GitHub environments](https://github.com/lucaswebsystems/openlimiter/settings/environments). Choose **New environment**, enter `desktop-signing` and click **Configure environment**. Under **Required reviewers**, add your own account and click **Save protection rules**. Leave self review available if you start the run. Repeat for `npm` or check its existing reviewer.
2. In `desktop-signing`, choose **Environment secrets**, **Add environment secret**. Name it `TAURI_SIGNING_PRIVATE_KEY`. Use the original key from secure storage, with no extra line break. GitHub cannot display the saved value. Keep the same key so installed clients can verify updates. Click **Add secret** and confirm the name appears in the environment.
3. Open [Settings, Secrets and variables, Actions](https://github.com/lucaswebsystems/openlimiter/settings/secrets/actions). Under **Repository secrets**, click the trash icon beside `TAURI_SIGNING_PRIVATE_KEY` and confirm **Delete secret**. The only copy in Actions belongs in `desktop-signing`.
4. Set up the publishers within two days of the first publish. An unused new record expires after two days. On npm, open each package, [core](https://www.npmjs.com/package/@openlimiter/core), [connectors](https://www.npmjs.com/package/@openlimiter/connectors), [adapters](https://www.npmjs.com/package/@openlimiter/adapters) and [openlimiter](https://www.npmjs.com/package/openlimiter). For each, open **Settings**, **Trusted Publisher**, **GitHub Actions**. Enter the four fields below, check direct **npm publish**, then click **Set up connection**. Verify all four records.

   | Field | Value |
   | --- | --- |
   | Organization or user | `lucaswebsystems` |
   | Repository | `openlimiter` |
   | Workflow filename | `npm-release.yml` |
   | Environment name | `npm` |

5. In **Settings**, **Publishing access** for each package, select the option requiring two factor authentication and disallowing tokens. Click **Update package settings** and confirm. In GitHub **Repository secrets**, delete `NPM_TOKEN`. Revoke the old release token in npm **Access Tokens**.

## Version preparation

1. Run the complete local test suite.
2. Apply the prepared stable release changeset.

```bash
corepack pnpm version
```

3. Confirm that `openlimiter`, `@openlimiter/core`, `@openlimiter/connectors` and `@openlimiter/adapters` have the same version.
4. Confirm that the desktop version carriers and the public site describe the intended release.
5. Review and commit the version changes on `main`. Wait to push the tag until npm verification succeeds.

## npm trusted publishing

1. Open [npm release](https://github.com/lucaswebsystems/openlimiter/actions/workflows/npm-release.yml), choose **Run workflow**, select `main`, enter the committed package version without `v` and type `PUBLISH`.
2. Review the commit and preparation checks. Use **Review deployments** to approve `npm`. Only the publish job has OIDC access. It uses the hosted runner with Node 22.14.0 or newer and npm 11.5.1 or newer. Provenance is automatic.
3. Confirm all four exact versions and their provenance, then install the CLI in a clean directory. Prereleases use the `beta` tag.

The job checks all four archive hashes before publishing dependencies and then the CLI. It skips a published version only when the registry integrity matches the approved archive. A mismatch or an older version stops the release. If the registry still lags after ten minutes, check the registry and rerun with the same archives.

## Desktop artifacts

1. Push the approved `v<version>` tag at the same commit to start [Desktop release](https://github.com/lucaswebsystems/openlimiter/actions/workflows/desktop-release.yml). For a retry, choose **Run workflow** and supply the existing tag.
2. Review the tag, workflow, signer lockfile and all three build results. Under **Review deployments**, approve `desktop-signing`. Signing stops if a hash differs or any exact npm version is missing.
3. Inspect the [draft release](https://github.com/lucaswebsystems/openlimiter/releases). Expect 19 assets including six versioned installers, six stable aliases, the macOS app archive, five detached signatures and `latest.json`. Windows installers have no code signing certificate. Confirm the SmartScreen path **More info**, **Run anyway**. The macOS app is signed ad hoc and updates stay manual.
4. Wait for verification of the uploaded updater files. Confirm seven platform entries, four for Linux and three for Windows. Compare the generic Windows installer kind with the previous live manifest. To repeat the checks without replacing files, dispatch the workflow with `verify_existing` selected.
5. Publish the reviewed draft manually only after owner approval. For a beta, select **Set as a prerelease** before publishing.

## Public site

1. Review the production environment values for the hosted checkout entry point.
2. Build the site locally.
3. Confirm the published downloads work. Deploy only after explicit approval.
4. Verify canonical URLs, the sitemap, robots rules, pricing, downloads, documentation and the transactional portal after deployment.

## Recovery

Stop before publishing a failed draft and leave the current site and public release in place. Fix the failure and retry the same tag only if its source is unchanged. For an already published defect, restore the last working site deployment if needed and ship a corrected higher version in the same order. Never replace public installers or reuse a published npm version.
