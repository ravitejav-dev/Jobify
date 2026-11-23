# Extension permissions

| Permission | Why it is needed |
|---|---|
| `storage`, `unlimitedStorage` | Profile, tracker, resumes, run recovery and cached job descriptions stay in the browser |
| `activeTab` | Lets the user run Jobify on the current tab after clicking the extension |
| `scripting` | Injects adapters into supported tabs and sites the user enabled |
| `tabs` | Tracks application tabs and opens queued jobs |
| `sidePanel` | Shows the quick-copy panel |
| `alarms` | Runs the user-configured queue schedule |
| `contentSettings` | Allows sign-in and apply popups only on supported ATS hosts and approved sites |

Host access covers supported ATS and first-party sign-in hosts, the public job APIs, Gemini, and localhost. The public job APIs are the ATS board APIs (Greenhouse, Ashby, Lever, SmartRecruiters, Workday), Amazon's career search, the Remotive, Remote OK, Himalayas and Jobicy remote boards, and USAJobs (read only when a key is saved). The feed only reads them; nothing is posted. Other sites use `optional_host_permissions`, so access is requested per site. `notifications`, `clipboardWrite`, `<all_urls>` and `web_accessible_resources` were removed.
