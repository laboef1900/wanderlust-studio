# Privacy policy

This page explains which data is processed when you visit {{site_name}} and what happens to it.

## Who is responsible

{{controller_name}}  
{{controller_address}}  
Email: {{controller_email}}

You can get in touch there at any time with questions about privacy or your data.

## Visiting the website

When you open a page, your browser sends technical data to the server: IP address, date and time, the address you requested, the page you came from, and details about your browser and operating system. The page cannot be delivered without this data.

{{#server_logs}}
This information is also kept in server logs. The logs are used to find errors and fend off attacks, and are deleted after {{log_retention_days}} days.
{{/server_logs}}

## Hosting

{{#self_hosted}}
The website and its images are self-hosted on the operator's own server in {{hosting_country}}. No external hosting provider is involved.
{{/self_hosted}}
{{#external_hosting}}
The website and its images are hosted by {{hosting_provider}} in {{hosting_country}}. For technical reasons, the provider may have access to the data listed above.
{{/external_hosting}}

## Cookies and browser storage

No cookies are set when you read this website. If you switch the appearance to light or dark, that choice is stored only in your browser. You can delete it there at any time.

{{#statistics}}
## Visitor statistics

This website counts visits with its own built-in statistics. It works without cookies, and no data goes to advertising or analytics services.

It stores the page you opened, the website you came from, campaign details in the link, your approximate country, and your device type, browser and operating system. Your IP address is processed only briefly and is not stored in the statistics. To count the visits of one day, it is combined with a random value and turned into a hash. The random value is replaced and deleted every day, so visits cannot be linked across several days.

Individual entries are deleted after {{statistics_retention_days}} days. Only daily totals remain after that. If your browser sends "Do Not Track" or "Global Privacy Control", you are not counted.
{{/statistics}}

{{#comments}}
## Comments

When you write a comment, your name, the text and the time are stored. You are welcome to use a nickname. No email address is required. Your name and text are publicly visible once the comment has been approved.

To protect against spam, your IP address is processed briefly in memory but not stored with the comment. Comments identified as spam are deleted after {{spam_retention_days}} days. Other comments stay stored until they are deleted. If you want your comment removed, just send a message.

{{#comments_ai_check}}
### Spam check with AI

Comments are checked automatically for spam before approval. Comments that simple rules have not already identified as spam are checked by an AI service from {{ai_provider}}. For this, the comment text, the title of the story and the language are sent, without the name field and without your IP address.

The contracting party is {{ai_contracting_party}}. The data may be processed in the following countries: {{ai_countries}}. Basis for the transfer abroad: {{ai_transfer_safeguard}}. According to the provider, the submitted texts are usually deleted within {{ai_retention_days}} days.

The AI can sort out a comment as spam, but it can never approve one. A person always decides what is published. If your comment was sorted out by mistake, just send a message.
{{/comments_ai_check}}
{{/comments}}

{{#photos_of_people}}
## People in photos

People may be visible in the photos. If you recognise yourself and do not want the picture to be published, get in touch and it will be removed.
{{/photos_of_people}}

## Links to other websites

This website contains links to other services. Data is sent to those providers only when you click a link. Their own privacy rules apply there.

## Your rights

You can ask for access to your data, have it corrected or deleted, and object to its processing. Where the law provides for it, you can also ask to receive your data. A message to the address above is enough.

You can also contact the responsible supervisory authority: {{supervisory_authority}}.

{{#gdpr}}
Where the EU General Data Protection Regulation applies, processing is based on the legitimate interest in running the website securely and reliably (Art. 6(1)(f) GDPR). You can also complain to the supervisory authority where you live.
{{/gdpr}}

## Changes

This privacy policy is updated when the website or the law changes. The version published here applies.

Last updated: {{last_updated}}
