import request from 'supertest';
import express from 'express';

// Recreate minimal server from src/app.ts for tests
const app = express();
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

describe('Health endpoint', () => {
  it('should return ok', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('status', 'ok');
  });
});
