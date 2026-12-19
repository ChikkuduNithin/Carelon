const { MongoClient } = require('mongodb');

/**
 * Connects to MongoDB and returns { client, db }.
 * serverSelectionTimeoutMS keeps failures fast (3 s) instead of the 30 s default.
 */
async function connectMongo(uri, dbName) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  return { client, db: client.db(dbName) };
}

module.exports = { connectMongo };
