# ListCub · UI/UX design kit

Extract the entire ZIP archive, then open [Overview.html](Overview.html) in a browser. No installation, build, server or internet connection is required. For the interactive shopping list, open [index.html](index.html). If your phone's file viewer only shows text, extract the archive on a computer and use a browser.

## Try it in a minute

1. Select the amber **2 / 3** next to Whole milk. Mark the remaining carton unavailable and confirm.
2. Tick Sourdough. Try **Undo**, then tick it again.
3. Choose **Finish shopping**. Check the preview and confirm. One carton of milk stays on the list.
4. Open **My lists** and choose **Private list**. The sample PIN is `123456`.
5. Select **Synced** and simulate going offline. Try changing a quantity. Reconnect using **Offline**.

The demo passcode, sample private PIN and simulated administration code are all `123456`. Use sample data only. Changes live in the current page and disappear on reload. Camera input uses your browser's file picker. Voice input, connectivity and screen wake are simulations. Administration is a read-only preview. There is no secure authentication, durable storage, private encryption, cloud synchronisation or background access. Do not deploy the demo as the production app.

## Contents

- [UI-UX-DESIGN.md](UI-UX-DESIGN.md) covers workflows and acceptance criteria in Simplified Chinese.
- [DESIGN-SYSTEM.md](DESIGN-SYSTEM.md) covers colour, typography, components and layout in Simplified Chinese.
- [Mobile](previews/mobile.png) and [desktop](previews/desktop.png) are visual layout studies, not browser screenshots.
- [tokens.css](assets/tokens.css), [app.css](assets/app.css) and [app.js](assets/app.js) contain design tokens and demonstration source.
- The cub illustration and milk reference photo are generated assets for this concept. The shopping basket mark is supplied as [SVG](assets/listcub.svg). Nunito is bundled with its [SIL Open Font Licence](assets/fonts/OFL.txt).

For implementation, use the ListCub v1.0 PRD and TDD for permissions, persistence and server behaviour. Treat the demo as an interaction reference.
