// Deliberate architecture violation fixture: the worker must never import a DB driver.
import pg from 'pg';
export const leaked = pg;
