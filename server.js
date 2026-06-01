/**
 * RewardVerse Backend Server (Express.js)
 * High-performance, highly secure Mini App transaction interface.
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
app.use(express.json());
app.use(cors());

// Establish Database Pool Connections
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

/**
 * 1. Security Middleware: Cryptographically verify Telegram InitData
 * Uses HMAC-SHA256 signature validation.
 */
function verifyTelegramAuth(req, res, next) {
    const initData = req.headers['x-telegram-init-data'];
    if (!initData) {
        return res.status(401).json({ error: 'Telegram authentication header missing' });
    }

    try {
        const params = new URLSearchParams(initData);
        const hash = params.get('hash');
        params.delete('hash');

        const sortedParams = Array.from(params.entries())
            .map(([key, value]) => `${key}=${value}`)
            .sort()
            .join('\n');

        // Derive secret key using SHA256 of the bot token
        const secretKey = crypto.createHmac('sha256', 'WebAppData')
            .update(BOT_TOKEN)
            .digest();

        const calculatedHash = crypto.createHmac('sha256', secretKey)
            .update(sortedParams)
            .digest('hex');

        if (calculatedHash !== hash) {
            return res.status(403).json({ error: 'Signature validation failed' });
        }

        // Parse User Data Object
        const userDataStr = params.get('user');
        if (!userDataStr) {
            return res.status(400).json({ error: 'User parameters missing from initialization data' });
        }

        req.tgUser = JSON.parse(userDataStr);
        next();
    } catch (err) {
        return res.status(401).json({ error: 'Malformed initData sequence: ' + err.message });
    }
}

/**
 * Helper to execute atomicity queries inside a single Client connection
 */
async function executeTransaction(callback) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

/**
 * XP Progress Level Evaluator
 * Threshold increments geometrically: level * 100 XP
 */
function calculateLevelUp(currentXp) {
    let lvl = 1;
    let requiredXp = 100;
    let tempXp = currentXp;

    while (tempXp >= requiredXp) {
        tempXp -= requiredXp;
        lvl++;
        requiredXp = lvl * 100;
    }
    return { level: lvl, remainingXp: tempXp, nextLevelRequiredXp: requiredXp };
}

/**
 * API: Sync Profile, Register Referral, Handle Onboarding
 */
app.post('/api/user/sync', verifyTelegramAuth, async (req, res) => {
    const { id, username, first_name, last_name } = req.tgUser;
    const { startParam } = req.body; // Represents Telegram deep-linking 'startapp' parameter

    try {
        const result = await executeTransaction(async (client) => {
            // Check if user exists
            let userRes = await client.query('SELECT * FROM users WHERE telegram_id = $1', [id]);
            let user = userRes.rows[0];

            if (!user) {
                let referrerId = null;
                if (startParam && !isNaN(parseInt(startParam))) {
                    const tempReferrer = parseInt(startParam);
                    if (tempReferrer !== id) {
                        const checkRef = await client.query('SELECT telegram_id FROM users WHERE telegram_id = $1', [tempReferrer]);
                        if (checkRef.rowCount > 0) {
                            referrerId = tempReferrer;
                        }
                    }
                }

                const insertQuery = `
                    INSERT INTO users (telegram_id, username, first_name, last_name, referred_by)
                    VALUES ($1, $2, $3, $4, $5)
                    RETURNING *
                `;
                const insertRes = await client.query(insertQuery, [id, username, first_name, last_name, referrerId]);
                user = insertRes.rows[0];

                // Execute First Login System Achievement
                await client.query(
                    'INSERT INTO user_achievements (telegram_id, achievement_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                    [id, 'first_login']
                );
                await client.query(
                    'UPDATE users SET current_coins = current_coins + 50.00, total_earned_coins = total_earned_coins + 50.00, achievement_count = achievement_count + 1 WHERE telegram_id = $1',
                    [id]
                );
                await client.query(
                    'INSERT INTO transactions (telegram_id, amount, tx_type, description) VALUES ($1, 50.00, $2, $3)',
                    [id, 'Daily Reward', 'First Login Reward']
                );

                // Increment referral counts on Referrer profile
                if (referrerId) {
                    await client.query(
                        'INSERT INTO referrals (referrer_id, referred_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                        [referrerId, id]
                    );
                    await client.query(
                        'UPDATE users SET referral_count = referral_count + 1 WHERE telegram_id = $1',
                        [referrerId]
                    );
                }
            } else {
                if (user.is_banned) {
                    return res.status(403).json({ error: 'User is banned from accessing RewardVerse' });
                }
                // Maintain active track timestamp
                await client.query('UPDATE users SET last_active = NOW() WHERE telegram_id = $1', [id]);
            }

            return user;
        });

        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'System profile sync fault: ' + err.message });
    }
});

/**
 * API: Claim Daily Reward System
 */
app.post('/api/rewards/daily-checkin', verifyTelegramAuth, async (req, res) => {
    const userId = req.tgUser.id;
    const checkInRewards = [10.00, 20.00, 30.00, 50.00, 70.00, 90.00, 100.00];

    try {
        const result = await executeTransaction(async (client) => {
            const todayStr = new Date().toISOString().split('T')[0];
            const checkQuery = 'SELECT * FROM daily_checkins WHERE telegram_id = $1';
            const checkRes = await client.query(checkQuery, [userId]);
            const checkin = checkRes.rows[0];

            let nextStreak = 1;
            if (checkin) {
                const lastCheck = new Date(checkin.last_checkin_date);
                const today = new Date(todayStr);
                const diffTime = Math.abs(today - lastCheck);
                const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                if (diffDays === 0) {
                    return { error: 'Daily login reward already claimed for today.' };
                } else if (diffDays === 1) {
                    // Progress sequence
                    nextStreak = (checkin.streak_count % 7) + 1;
                } else {
                    // Reset mechanism
                    nextStreak = 1;
                }

                await client.query(
                    'UPDATE daily_checkins SET last_checkin_date = $1, streak_count = $2 WHERE telegram_id = $3',
                    [todayStr, nextStreak, userId]
                );
            } else {
                await client.query(
                    'INSERT INTO daily_checkins (telegram_id, last_checkin_date, streak_count) VALUES ($1, $2, 1)',
                    [userId, todayStr]
                );
            }

            const earnedAmt = checkInRewards[nextStreak - 1];
            const xpReward = 10;

            // Increment balances
            const userUpdate = await client.query(
                `UPDATE users 
                 SET current_coins = current_coins + $1, 
                     total_earned_coins = total_earned_coins + $1,
                     xp = xp + $2
                 WHERE telegram_id = $3 RETURNING *`,
                [earnedAmt, xpReward, userId]
            );

            // Log Transaction
            await client.query(
                'INSERT INTO transactions (telegram_id, amount, tx_type, description) VALUES ($1, $2, $3, $4)',
                [userId, earnedAmt, 'Daily Reward', `Streak Day ${nextStreak} checkin`]
            );

            return { success: true, user: userUpdate.rows[0], earnedCoins: earnedAmt, xpReward };
        });

        if (result.error) return res.status(400).json(result);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Process execution error: ' + err.message });
    }
});

/**
 * API: Claim Ad Views Monetization
 * Validates cooldown limits (60 seconds) & daily views cap
 */
app.post('/api/ads/claim', verifyTelegramAuth, async (req, res) => {
    const userId = req.tgUser.id;
    const todayStr = new Date().toISOString().split('T')[0];

    try {
        const result = await executeTransaction(async (client) => {
            const userRes = await client.query('SELECT last_active FROM users WHERE telegram_id = $1', [userId]);
            if (userRes.rowCount === 0) return { error: 'User profiles unaligned' };

            const adQuery = 'SELECT * FROM ad_views WHERE telegram_id = $1 AND last_ad_date = $2';
            const adRes = await client.query(adQuery, [userId, todayStr]);
            const adRecord = adRes.rows[0];

            if (adRecord) {
                if (adRecord.views_count >= 100) {
                    return { error: 'Daily rewarded ad limitation reached (100 views/day).' };
                }

                const now = new Date();
                const diffSec = Math.floor((now - new Date(adRecord.last_watched_at)) / 1000);
                if (diffSec < 60) {
                    return { error: `Ad-request speed cap. Wait ${60 - diffSec} seconds.` };
                }

                await client.query(
                    'UPDATE ad_views SET views_count = views_count + 1, last_watched_at = NOW() WHERE telegram_id = $1 AND last_ad_date = $2',
                    [userId, todayStr]
                );
            } else {
                await client.query(
                    'INSERT INTO ad_views (telegram_id, last_ad_date, views_count, last_watched_at) VALUES ($1, $2, 1, NOW()) ON CONFLICT (telegram_id, last_ad_date) DO UPDATE SET views_count = views_count + 1, last_watched_at = NOW()',
                    [userId, todayStr]
                );
            }

            const rewardCoins = 25.00;
            const rewardXp = 15;

            // Apply rewards to user balance
            const userUpdate = await client.query(
                `UPDATE users 
                 SET current_coins = current_coins + $1, 
                     total_earned_coins = total_earned_coins + $1, 
                     xp = xp + $2 
                 WHERE telegram_id = $3 RETURNING *`,
                [rewardCoins, rewardXp, userId]
            );

            // Transaction log entry
            await client.query(
                'INSERT INTO transactions (telegram_id, amount, tx_type, description) VALUES ($1, $2, $3, $4)',
                [userId, rewardCoins, 'Ad Reward', 'Completed Ad View Video Segment']
            );

            return { success: true, user: userUpdate.rows[0], rewardCoins, rewardXp };
        });

        if (result.error) return res.status(400).json(result);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Ad system synchronization breakdown: ' + err.message });
    }
});

/**
 * API: Claim Game Session Completion Reward
 */
app.post('/api/games/complete', verifyTelegramAuth, async (req, res) => {
    const userId = req.tgUser.id;
    const { gameId, rewardCoins, xpEarned } = req.body;

    if (!gameId || isNaN(rewardCoins) || isNaN(xpEarned)) {
        return res.status(400).json({ error: 'Verification payload parameters invalid' });
    }

    // Server-side security checking to avoid game API manipulation
    if (rewardCoins > 300.00 || xpEarned > 100) {
        return res.status(400).json({ error: 'Security alert: Out of bound score values detected' });
    }

    try {
        const result = await executeTransaction(async (client) => {
            const userUpdate = await client.query(
                `UPDATE users 
                 SET current_coins = current_coins + $1, 
                     total_earned_coins = total_earned_coins + $1,
                     xp = xp + $2
                 WHERE telegram_id = $3 RETURNING *`,
                [rewardCoins, xpEarned, userId]
            );

            await client.query(
                'INSERT INTO transactions (telegram_id, amount, tx_type, description) VALUES ($1, $2, $3, $4)',
                [userId, rewardCoins, 'Game', `Completed game session: ${gameId}`]
            );

            return { success: true, user: userUpdate.rows[0] };
        });

        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * API: Submit Withdrawal Requests
 */
app.post('/api/wallet/withdraw', verifyTelegramAuth, async (req, res) => {
    const userId = req.tgUser.id;
    const { method, walletAddress, amountCoins } = req.body;

    if (!method || !walletAddress || isNaN(amountCoins)) {
        return res.status(400).json({ error: 'Required input values structurally invalid' });
    }

    const CONVERSION_RATE = 10000; // 10,000 Coins = 5 BDT
    if (amountCoins < 2000) {
        return res.status(400).json({ error: 'Minimum withdrawal amount threshold is 2,000 Coins' });
    }

    try {
        const result = await executeTransaction(async (client) => {
            const userRes = await client.query('SELECT * FROM users WHERE telegram_id = $1', [userId]);
            const user = userRes.rows[0];

            if (!user) return { error: 'Unknown User credentials' };
            if (user.current_coins < amountCoins) {
                return { error: 'Insufficient account coins balance allocation' };
            }

            const conversionBdt = (amountCoins / CONVERSION_RATE) * 5;

            // Record Pending Request
            await client.query(
                `INSERT INTO withdrawals (telegram_id, method, wallet_address, amount_coins, conversion_bdt, status)
                 VALUES ($1, $2, $3, $4, $5, 'Pending')`,
                [userId, method, walletAddress, amountCoins, conversionBdt]
            );

            // Deduct Coins
            const userUpdate = await client.query(
                'UPDATE users SET current_coins = current_coins - $1 WHERE telegram_id = $2 RETURNING *',
                [amountCoins, userId]
            );

            // Register Transaction Log
            await client.query(
                'INSERT INTO transactions (telegram_id, amount, tx_type, description) VALUES ($1, $2, $3, $4)',
                [userId, -amountCoins, 'Withdrawal', `Requested ${method} exchange out`]
            );

            return { success: true, user: userUpdate.rows[0] };
        });

        if (result.error) return res.status(400).json(result);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * API: Fetch Global Leaderboards (Daily, Weekly, Referrals)
 */
app.get('/api/leaderboards', verifyTelegramAuth, async (req, res) => {
    try {
        const coinsBoard = await pool.query(
            'SELECT telegram_id, username, first_name, current_coins, current_level FROM users ORDER BY current_coins DESC LIMIT 50'
        );
        const xpBoard = await pool.query(
            'SELECT telegram_id, username, first_name, xp, current_level FROM users ORDER BY xp DESC LIMIT 50'
        );
        const refBoard = await pool.query(
            'SELECT telegram_id, username, first_name, referral_count FROM users ORDER BY referral_count DESC LIMIT 50'
        );

        res.json({
            coins: coinsBoard.rows,
            xp: xpBoard.rows,
            referrals: refBoard.rows
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * API: Retrieve Historical Ledger Logs
 */
app.get('/api/user/history', verifyTelegramAuth, async (req, res) => {
    const userId = req.tgUser.id;
    try {
        const txs = await pool.query(
            'SELECT * FROM transactions WHERE telegram_id = $1 ORDER BY created_at DESC LIMIT 100',
            [userId]
        );
        const withdrawals = await pool.query(
            'SELECT * FROM withdrawals WHERE telegram_id = $1 ORDER BY created_at DESC LIMIT 50',
            [userId]
        );

        res.json({
            transactions: txs.rows,
            withdrawals: withdrawals.rows
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * API: Handle System Tasks Completing Events
 */
app.post('/api/missions/complete', verifyTelegramAuth, async (req, res) => {
    const userId = req.tgUser.id;
    const { missionId } = req.body;

    try {
        const result = await executeTransaction(async (client) => {
            const mRes = await client.query('SELECT * FROM missions WHERE id = $1 AND is_active = true', [missionId]);
            const mission = mRes.rows[0];
            if (!mission) return { error: 'Selected Mission is unavailable or invalid' };

            const checkDone = await client.query(
                'SELECT id FROM user_missions WHERE telegram_id = $1 AND mission_id = $2',
                [userId, missionId]
            );
            if (checkDone.rowCount > 0) return { error: 'Mission execution task already claimed' };

            await client.query(
                'INSERT INTO user_missions (telegram_id, mission_id) VALUES ($1, $2)',
                [userId, missionId]
            );

            // Increment resources balance properties
            const userUpdate = await client.query(
                `UPDATE users 
                 SET current_coins = current_coins + $1, 
                     total_earned_coins = total_earned_coins + $1, 
                     xp = xp + $2
                 WHERE telegram_id = $3 RETURNING *`,
                [mission.reward_coins, mission.reward_xp, userId]
            );

            // Register Transaction
            await client.query(
                'INSERT INTO transactions (telegram_id, amount, tx_type, description) VALUES ($1, $2, $3, $4)',
                [userId, mission.reward_coins, 'Mission', `Completed: ${mission.title}`]
            );

            return { success: true, user: userUpdate.rows[0] };
        });

        if (result.error) return res.status(400).json(result);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * ==========================================
 * ADMIN CONSOLE SYSTEM ROUTE ENDPOINTS
 * ==========================================
 */
const ADMINS = [639201948, 12345678]; // Add primary developer/moderator telegram IDs here

function checkAdminPrivileges(req, res, next) {
    if (!ADMINS.includes(req.tgUser.id)) {
        return res.status(403).json({ error: 'Access Denied: Administrative Clearance Required' });
    }
    next();
}

app.get('/api/admin/dashboard', verifyTelegramAuth, checkAdminPrivileges, async (req, res) => {
    try {
        const stats = await pool.query(`
            SELECT 
                (SELECT COUNT(*) FROM users) as total_users,
                (SELECT SUM(current_coins) FROM users) as circulating_coins,
                (SELECT COUNT(*) FROM withdrawals WHERE status = 'Pending') as pending_withdrawals,
                (SELECT COUNT(*) FROM referrals) as total_referrals
        `);
        const recentWithdrawals = await pool.query(`
            SELECT w.*, u.username, u.first_name 
            FROM withdrawals w 
            JOIN users u ON w.telegram_id = u.telegram_id 
            ORDER BY w.created_at DESC LIMIT 50
        `);

        res.json({
            overview: stats.rows[0],
            withdrawals: recentWithdrawals.rows
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/withdrawal/update', verifyTelegramAuth, checkAdminPrivileges, async (req, res) => {
    const { withdrawalId, status, notes } = req.body;

    try {
        const result = await executeTransaction(async (client) => {
            const wRes = await client.query('SELECT * FROM withdrawals WHERE id = $1', [withdrawalId]);
            const withdrawal = wRes.rows[0];
            if (!withdrawal) return { error: 'Selected withdrawal instance target not resolved' };

            if (withdrawal.status !== 'Pending') {
                return { error: 'Withdrawal record instance is already resolved status' };
            }

            if (status === 'Approved' || status === 'Paid') {
                await client.query(
                    'UPDATE withdrawals SET status = $1, admin_notes = $2, processed_at = NOW() WHERE id = $3',
                    [status, notes, withdrawalId]
                );
            } else if (status === 'Rejected') {
                // Refund coins
                await client.query(
                    'UPDATE withdrawals SET status = $1, admin_notes = $2, processed_at = NOW() WHERE id = $3',
                    [status, notes, withdrawalId]
                );
                await client.query(
                    'UPDATE users SET current_coins = current_coins + $1 WHERE telegram_id = $2',
                    [withdrawal.amount_coins, withdrawal.telegram_id]
                );
                await client.query(
                    'INSERT INTO transactions (telegram_id, amount, tx_type, description) VALUES ($1, $2, $3, $4)',
                    [withdrawal.telegram_id, withdrawal.amount_coins, 'Admin Adjust', `Withdrawal rejected refund: ${notes}`]
                );
            }

            return { success: true };
        });

        if (result.error) return res.status(400).json(result);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Server Initialization Boot Sequence
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`[Production Server Running] Interface operational on socket port: ${PORT}`);
});
