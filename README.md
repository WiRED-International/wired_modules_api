# wired_modules_api

Google Maps browser and backend geocoding configuration, transitional key selection,
non-secret examples, and the future migration/rollback sequence are documented in
[geocoding reliability](docs/geocoding-reliability.md#google-key-separation-and-transition).

To run the server, use the command: npm start

To seed the data, use the command npm run seed\

To get the latest client build, the repository for the client app must be in an adjacent folder to this project.  Then, in the client, if you run:
```bash
npm run sync
```
...the server will have the latest client build and starting the server is all that is needed for the front end assets to be delivered by the server
