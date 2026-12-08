# Athlete directory

The mobile `/profiles` screen has two views:

- **Discover** shows cleared athletes with a published video, ordered by their newest clip. Each card has one still preview that opens the video with the athlete's feed as swipe context.
- **All athletes** shows the full cleared roster alphabetically in compact rows. Published profiles open the profile; otherwise a video-bearing athlete opens their video list. Athletes with neither have a disabled row labeled “Videos coming soon.”

Search, school, and sport filters apply to both views and survive tab changes. A Discover search with no videos offers a link to the same search in All athletes.

A single optional spotlight uses the lowest existing staff-assigned ambassador rank among athletes with videos. It is omitted while filtering, and the spotlight athlete is excluded from the remaining cards. No new editorial settings are needed.

## API and rollout

`GET /v1/profiles?include=latestVideo` includes an optional `latestVideo` on each athlete chip (`id`, `title`, `thumbUrl`, `publishedAt`). The default endpoint and ambassador responses remain unchanged. The mobile Following screen continues using the default response.

The API reads the newest clip from each cleared athlete's sparse creator index, with at most eight queries running concurrently. It does not scan the content table. Preview metadata is validated against the shared contract: a malformed clip is omitted without removing its athlete from the roster. A failed index query fails the request so the client can offer a retry. Preview responses are never persisted by the mobile client and use the directory endpoint's existing `no-store` policy.

Deploy the updated profiles-list API before releasing the updated mobile screen: the previous API ignores `include` and has no preview metadata to populate Discover. The regular athlete directory is independent of the ambassador feature flag; the ambassador rail and route retain that flag.

Deploy the Admin clearance controls with the API, and have staff review existing athletes before releasing mobile. Missing `publicVisible` means hidden; roster imports preserve both clearance and profile publication. Clearing an athlete does not publish their full profile.

## Verification

Run the local gates from the repository root:

```sh
npm run typecheck
npm test
npm run lint
npm run synth
```

Run `npx expo export --platform web` from `mobile/` for the route smoke build. The directory handler tests cover optional previews, malformed metadata, roster pagination, clearance, creator identity, query concurrency, index failures, and origin protection. Mobile unit tests cover combined filters, alphabetical browsing, discovery order, spotlight selection, and video route context.

Before releasing a deployed stage, verify these flows on a device against that stage:

| Setup or action | Expected result |
|---|---|
| Open Profile → Browse athletes as a guest | Discover opens independently of the ambassador flag. |
| Select school and sport, search a name, then change tabs | Filters persist; All athletes sorts the matching cleared roster A–Z. |
| Search in Discover for a cleared athlete without clips | No-video state offers All athletes with the same filters. |
| Open a preview, then swipe | The selected video opens with that athlete's feed and pages through their clips. |
| Open an athlete with `publicVisible=true`, `profilePublished=false`, and a clip | Their video listing opens; it shows loading while fetching and cannot be hidden by an earlier About selection. The profile API returns 404. |
| Open a cleared, published athlete | The full profile opens with Content and About. |
| Browse a cleared athlete without clips or a published profile | All athletes shows a disabled “Videos coming soon” row. |
| Revoke public clearance, then refresh or reopen | The athlete disappears from the directory; their profile and creator listing return 404. |
| Fail an initial directory request, then retry | A retry state appears; recovery restores the roster. A failed refresh with cached data identifies the results as previous results. |

Local tests and builds do not establish that the updated stacks are deployed or that staff have cleared the intended roster. Complete these stage and device checks after deployment.
