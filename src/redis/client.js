/**
 * Redis client module
 * Manages Redis connection with proper error handling and reconnection logic
 */

import { createClient } from 'redis';
import config from '../config/config.js';

let client = null;
let isConnected = false;

const STARTUP_CONNECT_TIMEOUT_MS = 5000;

/**
 * Initialize Redis client, bounded by a startup timeout so a slow/unreachable
 * Redis never blocks the gateway from starting (fail-open by design).
 */
async function initializeClient() {
    if (client && isConnected) {
        return client;
    }

    try {
        client = createClient({
            socket: {
                host: config.redis.host,
                port: config.redis.port,
                reconnectStrategy: config.redis.retryStrategy,
            },
            password: config.redis.password,
        });

        client.on('error', (err) => {
            console.error('Redis Client Error:', err.message);
            isConnected = false;
        });

        client.on('ready', () => {
            console.log('Redis client ready');
            isConnected = true;
        });

        client.on('end', () => {
            console.log('Redis client connection ended');
            isConnected = false;
        });

        console.log(`Attempting Redis connection (timeout: ${STARTUP_CONNECT_TIMEOUT_MS}ms)...`);

        await Promise.race([
            client.connect(),
            new Promise((_, reject) =>
                setTimeout(
                    () => reject(new Error(`Redis connection timed out after ${STARTUP_CONNECT_TIMEOUT_MS}ms`)),
                    STARTUP_CONNECT_TIMEOUT_MS
                )
            ),
        ]);

        return client;
    } catch (error) {
        console.warn(`Redis unavailable at startup (${error.message}) — continuing in fallback mode. Redis will keep retrying in the background.`);
        isConnected = false;
        throw error;
    }
}

export async function getClient() {
    try {
        if (!client || !isConnected) {
            await initializeClient();
        }
        return client;
    } catch (error) {
        return null;
    }
}

export async function isAvailable() {
    try {
        const redisClient = await getClient();
        if (!redisClient) return false;
        await redisClient.ping();
        return true;
    } catch (error) {
        return false;
    }
}

export async function close() {
    if (client) {
        try {
            await client.quit();
            isConnected = false;
        } catch (error) {
            console.error('Error closing Redis connection:', error.message);
        }
    }
}

export { initializeClient };