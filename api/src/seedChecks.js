/**
 * Initial deployment checklist. Inserted into the "checks" collection only when
 * it is empty, so every item shown in the UI is real data stored in MongoDB.
 */
export const seedChecks = Object.freeze([
  {
    title: 'API resolves mongodb by service name',
    description: "Docker's embedded DNS maps mongodb to the database container on stackpulse-net.",
    category: 'Network',
    passed: true,
  },
  {
    title: 'Startup waits for a healthy database',
    description: 'The API starts only after mongosh answers an authenticated ping inside the mongodb container.',
    category: 'Boot order',
    passed: true,
  },
  {
    title: 'Credentials authenticate against admin',
    description: 'MONGO_URI sets authSource=admin so the root user is verified by MongoDB before queries run.',
    category: 'Config',
    passed: true,
  },
  {
    title: 'Data persists in a named volume',
    description: 'mongo_data is mounted at /data/db, so records survive a full stack restart.',
    category: 'Persistence',
    passed: true,
  },
  {
    title: 'Nginx forwards /api to api:5000',
    description: 'Same-origin requests reach the backend without exposing CORS to the browser.',
    category: 'Proxy',
    passed: true,
  },
]);
