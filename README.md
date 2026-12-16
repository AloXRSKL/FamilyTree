# Family tree

A shared family tree that relatives edit together, live. Cards for each person (photo, name, dates, residence, notes), lines for parents, children and spouses.

- `index.html`, `style.css`, `app.js`: the site (plain HTML, CSS and JavaScript, no build step).
- `config.js`: Supabase Project URL and anon key. Leave them empty and the tree saves in the browser only.
- `supabase-setup.sql`: run once in the Supabase SQL editor to create the tables and security rules.
- `supabase-step3.sql`: run once after that, to add invites, "this is me" card claims and the change history.

Hosted with GitHub Pages from the `main` branch.

Look inspired by the Reactive CSS "Flow Board" demo (https://reactivecss.com).
