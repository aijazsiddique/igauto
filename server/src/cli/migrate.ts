import { migrate } from '../migrate.js';
import { closeDb } from '../db.js';

migrate((m) => console.log(m))
  .then(() => closeDb())
  .then(() => console.log('migrations done'))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
