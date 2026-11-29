# Plugin Academy for DeepSeek Harness

Learn to build plugins with [Plugin Academy](https://plugin.academy) and your
Harness agents. Use Academy MCP for lessons, curriculum updates, and private
learning progress, and discover plugin indexes in Harness's **Discover** tab.

The plugin uses the repository's [icon.svg](./icon.svg) logo.

## Install

You need DeepSeek Harness **0.2.2-rc.3 or newer, below 0.3.0**, and a Desktop or
Web profile.

```sh
dsh plugin --profile <profile> add @plugin-academy/dsh-plugin-academy
```

Replace `<profile>` with your profile name. Restart Harness and open
**Plugins → Plugin Academy**. Enable **Custom plugin indexes** under
**Experimental plugins** to add or remove sources.

## Find and add an index

The learning overview stays at the top of **Plugin Academy**. Catalog settings,
**Add by URL**, and refresh actions live beside **Browse Plugin Indexes** below it.

**Browse Plugin Indexes** separates Academy, Community, and Official
collections. Each card shows how many plugins the publisher lists. An
**Added** badge by the card's actions means the index is already in your
profile.

- Search the catalog by index, publisher, package, or tag. Select **View
  Plugins** to see names, descriptions, listed versions, authors, and source
  links before deciding whether to add an index. Then choose **Add Index** to
  make that source available in **Discover**.
- If an index can't be previewed, open the original index or use any highlights
  shared in the catalog.
- Have a direct index URL? Choose **Add by URL** and paste it. For example, the
  [Featured index](https://plugin.academy/dsh/featured/index.json) can be added
  without loading a catalog.

Adding an index does not install plugins. Removing an index leaves installed
plugins in place. Review the publisher, plugin source, and permissions before
installing anything.

## Change the catalog

In the **Plugin Academy** tab, open **Catalog Settings**. Paste a compatible
catalog URL or choose **Use Plugin Academy**, then select **Save Catalog Settings**.
To hide catalog browsing, check **Show Only Added Indexes** and save. You can
still use **Add by URL**. This setting does not remove indexes or plugins.
To browse a catalog again, uncheck the option, choose a catalog URL, and save.

The [default catalog](https://plugin.academy/catalogs/dsh/catalog.json) lists
indexes; it is not itself an index for **Add by URL**. Catalog URLs use HTTPS
(loopback HTTP is allowed for development).

## Connect Academy MCP tools

Open **Plugins → Plugin Academy** and use the Academy connection panel.
Choose **Connect**, then open the authorization link. Sign in with Google on
`plugin.academy`, review the curriculum and progress permissions, and approve.
The plugin registers Academy tools with Harness after authorization succeeds.
Catalog browsing does not require this connection.

**Learn with your agents** explains learning paths, private progress, and
curriculum updates. Use **Copy prompt** to copy a suggested learning request,
then paste it into a Harness conversation. Copying does not invoke MCP tools or
change progress. Agents should save progress only when you request it.
**Browse Academy lessons** opens the public website without requiring MCP.
Expand **Explore the learning MCP tools** for the underlying tool names.

The panel shows one account action at a time: **Connect** starts or retries
sign-in; **Disconnect MCP** cancels an available sign-in link, resets a failed
connection, or removes a connected account.

Web profiles return through a public, data-free landing page before using
Harness's authenticated callback API. This preserves Harness's Strict browser
cookie without putting its launch token in an OAuth redirect. Desktop profiles
use a temporary, browser-bound loopback callback on `127.0.0.1`; return to Harness
when the browser confirms connection.

Account and catalog requests use Harness's selected fetch carrier or Desktop's
authenticated custom-protocol proxy. Desktop explicitly selects the loopback
callback even when its proxy omits Origin. The MCP API accepts these native
requests only after Harness admits an authenticated owner; browser Origin
checks and JSON-only account actions remain enforced. After updating a local
plugin build, restart Harness to reload both its host and client bundles.
If checking the connection fails, the panel reports the HTTP or response error
and stops the loading indicator; **Check Connection** retries it.

Access and refresh tokens, client registration, and PKCE state remain in
Harness's protected credential store. SDK discovery state omits absent optional
fields so saved grants satisfy the store's JSON-only contract. They are not exposed to browser storage
or the model. Refreshes are serialized with credential updates, and saved grants
restore when the plugin restarts. The native MCP tool adapter handles results
and cancellation; this connector supplies browser OAuth because the native MCP
manager does not yet provide it.

**Disconnect** removes local credentials and tools and requests server
revocation. If revocation fails, the panel reports it: use
[Connected MCP apps](https://plugin.academy/oauth/connections) to revoke the grant.
Website sign-out alone does not disconnect MCP.

The default endpoint is `https://mcp.plugin.academy/mcp`. The optional `mcpUrl`
configuration, then `DSH_PLUGIN_ACADEMY_MCP_URL`, can override it independently
of the catalog. HTTPS is required except for loopback development. Disconnect
before changing endpoints.

## Publish or contribute

- [Provide your own catalog](docs/catalogs.md) on any HTTPS host.
- [Propose an index or correct catalog metadata](https://github.com/plugin-academy/agent-resources).
  Community publishers can keep indexes on their own hosts.
- See the [contribution guide](CONTRIBUTING.md) to work on the plugin or
  [native index definitions](docs/indexes.md).
