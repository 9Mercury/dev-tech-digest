import { closeDb, migrate } from "@/lib/db";

migrate()
  .then(() => console.log("schema is up to date"))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(closeDb);
