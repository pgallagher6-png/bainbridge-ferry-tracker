# Bainbridge Ferry Tracker

Real-time ferry tracker for the Bainbridge Island - Seattle route. Live data from Washington State Ferries.

## Features

- ⏱️ **Next ferry countdown** - Know exactly when to leave
- 🚢 **Live vessel tracking** - See which boat and where it is
- 🚗 **Space availability** - Real-time vehicle spaces
- 🅿️ **Parking status** - Terminal parking availability
- 📱 **Mobile optimized** - Works great on phones
- 🔄 **Auto-refresh** - Updates every 30 seconds

## Added December 27, 2026

- **Late or on time** - the top card says whether the boat is on time or about how many minutes late, from where the boat actually is, and a late boat stays on screen until it really leaves
- **Real car count** - drive-up spaces left, from WSF, on the top card and in the list
- **Where the boat is now** - at which dock, or crossing and when it is due
- **Usual sailings** - star a sailing and it leads the screen when it is within three hours (stars are kept on the phone)

Added that evening, after a boat sat at the dock half an hour late:

- **Follows the boats** - the top card goes to whichever sailing will really leave first, and a late boat's big time is when to expect it. While the boat has not left the far dock it reads "no sooner than", because that time slips for as long as the boat sits
- **Both boats, always** - each is named on the map with its heading, and each has its own status line
- **Held at the dock** - a boat ten or more minutes late at the near dock says so, and the next boat is shown under the map

Later that evening, after comparing against another tracker and the WSDOT app:

- **Car count stays** - WSF drops a sailing's count once its printed time passes, even while the boat is still loading. The last count is kept and shown with the time it is from ("76 car spaces left at 5:34 PM")
- **A leaving time for a late boat at the dock** - from when the boat tied up plus a normal stop, in place of the printed time. Both of these rely on the page or the server having seen the boat come in; opened cold, the page says "Still at the dock" and how far behind it is. Once the estimate has passed, the line under the time counts how long the boat has sat ("At the dock 20 min")

- **Full, and what to do about it** - when the next sailing has no drive-up space left, the top card reads "Full · next with space 7:15 PM" and the line under the map says when that boat will really leave and how much room it has

Trimmed the same night, because the screen still had too many words:

- **One line under the big time** - the countdown and the status together ("In about 38m · 27 min late")
- **Car spaces once** - the pill on the top card only
- **The map speaks for the boats** - the two boat sentences are gone; words appear only when there is no position to draw

Live boat and space data come through `api/live.js` on Vercel. The printed schedule still comes
through the Cloudflare Worker. If the live data is down the page shows the schedule alone.

## Route Coverage

Focused exclusively on the Bainbridge Island ↔ Seattle route:
- Bainbridge Terminal (Winslow)
- Seattle Terminal (Colman Dock)

## Data Sources

- Washington State Ferries API (official real-time data)
- WSDOT terminal cameras (parking analysis coming soon)

## Technology

- Pure HTML/CSS/JavaScript (no framework dependencies)
- WSDOT REST API integration
- Mobile-first responsive design
- Progressive Web App ready

## Future Features

- Push notifications for delays
- Historical pattern analysis
- Walk-on vs drive-on optimizer
- Native mobile apps (iOS/Android)

---

Built for the 6 million annual riders of WSF's busiest route.
