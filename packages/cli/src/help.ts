const COMMON = `Common options:
  --json             Print results as JSON to stdout and errors as JSON to stderr
  --timeout <sec>    Network deadline (default 30; auth login 300)
  --debug            Print a communication log to stderr
  -h, --help         Show help`;

const BODY = `  --file <path>      Markdown file with the body (without Frontmatter)
  --stdin            Read the body from standard input
                     The body is saved with spaces between Japanese and alphanumerics (as on the Web)`;

export const HELP = {
  "": `Usage: cms <command> [options]

See cms docs list for detailed usage and guidance for agents.

  cms article list             Search articles
  cms article get <id>         Get an article
  cms article create           Create a draft
  cms article update <id>      Update a draft
  cms article lint <id>        Proofread a saved article locally
  cms image upload <file>      Convert and upload an image
  cms auth login               Log in by approving in the browser
  cms auth status              Check the login status
  cms auth logout              Remove this device's login
  cms doctor                   Check the required tools, login and settings
  cms docs list                List the bundled docs
  cms docs show <topic>        Show a bundled doc

<id> is an article ID such as blog/<name>.md, product/<name>.md or about.md.
Publishing, deleting, renaming and history are done on the Web.
Help for each command: cms article update --help

${COMMON}
  -V, --version      Show the version

Environment variables:
  CMS_API_URL        Server to connect to (default https://cms-cli.suzuuuuu09.com)

Exit codes: 0 success, 1 failure, 2 usage error`,

  "article list": `Usage: cms article list [options]

  --query <text>     Search title, slug, article ID and body (body-only matches come last)
  --type <type>      blog, product, page
  --tag <tag>        Articles with this tag
  --status <status>  draft, published, unpublished
  --has-draft        Articles with a draft in progress (including edits to published ones)
  --limit <n>        1-100 (default 20)
  --cursor <value>   Continue from the previous result (meta.nextCursor)

${COMMON}

Details: cms docs show article`,

  "article get": `Usage: cms article get <id> [options]

Gets the draft if there is one, otherwise the content on main.

  --raw              Print only the body as is (cannot be used with --json)
  --meta-only        Leave out the body and print the revision, Frontmatter and so on
  --output <path>    Write only the body to a new file and print the rest (never overwrites)
                     Only one of --raw, --meta-only and --output can be used
  --main             Get the content on main

${COMMON}

Details: cms docs show article`,

  "article create": `Usage: cms article create --type <blog|product> --slug <slug> [options]

  --title <text>
  --tag <tag>        Repeat to set several
  --description <text>
  --category <value> blog only: tech, idea, private, work
  --emoji <emoji>    blog only
${BODY}

${COMMON}

Details: cms docs show article`,

  "article update": `Usage: cms article update <id> --revision <value> [options]

Updates only the fields you pass. For --revision, pass the value you got from
cms article get before editing. On REVISION_CONFLICT, get the latest article,
check the differences and edit again.

  --title <text>         --clear-title
  --tag <tag>            --clear-tags         (--tag replaces all tags; repeatable)
  --description <text>   --clear-description
  --category <value>     --clear-category     (blog only: tech, idea, private, work)
  --emoji <emoji>        --clear-emoji        (blog only)
  --slug <slug>          Only for articles that have never been published
${BODY}

${COMMON}

Details: cms docs show article`,

  "article lint": `Usage: cms article lint <id> [options]
       cms article lint --file <path> [options]

Proofreads an article locally. The body is not sent to the server (only settings are fetched).
The exit code is 0 even with findings. Nothing is fixed or saved automatically.

  --file <path>      Unsaved Markdown file (without Frontmatter). No article ID needed
  --main             Proofread the content on main (only with an article ID)
  --formatted        Apply the save-time formatting first (positions refer to the formatted body)

${COMMON}

Details: cms docs show article`,

  "image upload": `Usage: cms image upload <file> --article <id> [options]

Converts an image and stores it in the private image store. Prints a Markdown reference on success.
Conversion requires Bun.

  --article <id>           Target article ID (blog/<name>.md etc.; required)
  --idempotency-key <key>  If the result is unknown, retry with the same key

${COMMON}

Details: cms docs show image`,

  "auth login": `Usage: cms auth login

Logs in with cloudflared. You approve the printed URL in a browser.
Waiting for the approval also counts against --timeout (default 300 seconds). If approval takes
longer, set something like --timeout 600. When the deadline passes, cloudflared is stopped and
TIMEOUT is returned.

${COMMON}

Details: cms docs show authentication`,

  "auth status": `Usage: cms auth status

${COMMON}

Details: cms docs show authentication`,

  "auth logout": `Usage: cms auth logout

Removes the login that cloudflared saved on this device. The Web login stays.
If you are logged in to other apps of the same Access team with cloudflared, you must log in again next time.

${COMMON}

Details: cms docs show authentication`,

  doctor: `Usage: cms doctor

Checks Node.js, Bun, cloudflared, the proofreading files, the login and the server settings.
The exit code is 0 even when a check fails. With --json, read data.ok.

${COMMON}

Details: cms docs show error-handling`,

  "docs list": `Usage: cms docs list

Lists the bundled doc topics. No network access or authentication.

${COMMON}

Details: cms docs show <topic>`,

  "docs show": `Usage: cms docs show <topic>

Shows a bundled doc. No network access or authentication.

List: cms docs list

${COMMON}`,
} as const;

export type CommandName = Exclude<keyof typeof HELP, "">;
