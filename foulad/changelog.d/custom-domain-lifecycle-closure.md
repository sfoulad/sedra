domains: real serving status, replacement and safe removal for custom domains

- Additive contract (domains.list, domains.add, domains.check, GET and POST /sedra/app/businesses/:tenant/domains, POST .../domains/:id/check): every domain carries `serving` and bilingual `serving_blockers` (domain_not_active, website_not_published, website_offline, business_inactive, test_business). A verified domain is not complete until the website is really served through it.
- Additive on website.status: `custom_domains` { state: none | setting_up | needs_attention | ready_not_serving | serving, serving_host, domains[] } for Website Studio.
- Additive input on domains.add and the add route: `replaces_domain_id`. When the new domain is live it becomes primary and the old one is released at Cloudflare.
- Removing the primary domain promotes another live custom domain of the same business. A Cloudflare-connected domain is no longer marked removed while the edge token is missing (it stays, with reason edge_not_configured), and a hostname created at Cloudflare while its domain was being removed is released again, so nothing is orphaned or counted against capacity.
- Only a live custom domain can be made primary (reason domain_not_active).
- A hostname created at Cloudflare for a claim is released again only when that row was removed or is gone, never when the claim moved to another business (the hostname is shared by name). A failed release of the replaced domain is kept (`dns_status.replaces` stays until it succeeds) and retried by the 10-minute sync job; no contract change.
