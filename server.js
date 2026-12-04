const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const bodyParser = require('body-parser');

const app = express();
app.use(cors());
app.use(bodyParser.json());

// Koneksyon sa PostgreSQL/pgAdmin 4
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

// 1. API para sa Login
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query(
            'SELECT * FROM users WHERE username = $1 AND password = $2',
            [username, password]
        );
        if (result.rows.length > 0) {
            res.json({
                success: true,
                role: result.rows[0].role,
                username: result.rows[0].username
            });
        } else {
            res.json({ success: false, message: 'Wrong username o password!' });
        }
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2. API para makuha ang Inventory Data
app.get('/api/inventory', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT p.product_id, p.product_name, p.stock, p.price, p.category_id, c.category_name
            FROM product p
            LEFT JOIN category c ON p.category_id = c.category_id
            ORDER BY p.product_id ASC
        `);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 3. API para makuha ang Sales Data (Admin sees all, User sees their own)
app.get('/api/sales', async (req, res) => {
    const { username, role } = req.query;
    try {
        let query = `
            SELECT 
                o.order_id AS order_id, 
                c.customer_name AS customer_name, 
                p.product_name AS product_name, 
                ol.quantity AS quantity, 
                ol.subtotal AS subtotal, 
                o.order_date AS order_date, 
                pay.payment_status AS payment_status
            FROM orders o 
            JOIN customer c ON o.customer_id = c.customer_id 
            JOIN order_line ol ON o.order_id = ol.order_id 
            JOIN product p ON ol.product_id = p.product_id 
            LEFT JOIN payment pay ON o.order_id = pay.order_id 
        `;
        const params = [];

        if (role === 'user' && username) {
            query += ` WHERE LOWER(c.customer_name) = LOWER($1) `;
            params.push(username);
        }

        query += ` ORDER BY o.order_date DESC`;
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 4. API to INSERT a new product (Blocks duplicate Category IDs & fills deleted Product ID gaps)
app.post('/api/inventory', async (req, res) => {
    const { product_name, stock, price, category_id } = req.body;
    const catId = parseInt(category_id, 10) || 1;
    const stockNum = parseInt(stock, 10);
    const priceNum = parseFloat(price);

    if (!product_name || !product_name.trim()) {
        return res.status(400).json({ success: false, message: 'Product name is required!' });
    }
    if (isNaN(stockNum) || stockNum < 0 || isNaN(priceNum) || priceNum < 0) {
        return res.status(400).json({ success: false, message: 'Valid stock and price are required!' });
    }

    try {
        await pool.query('BEGIN');

        const prodCatCheck = await pool.query(
            'SELECT product_id FROM product WHERE category_id = $1',
            [catId]
        );
        if (prodCatCheck.rows.length > 0) {
            await pool.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                message: `Category ID ${catId} is already in use! Choose a different ID.`
            });
        }

        const checkOne = await pool.query('SELECT 1 FROM product WHERE product_id = 1');
        let nextProductId = 1;
        if (checkOne.rows.length > 0) {
            const nextIdRes = await pool.query(`
                SELECT MIN(t1.product_id + 1) AS next_id
                FROM product t1
                LEFT JOIN product t2 ON t1.product_id + 1 = t2.product_id
                WHERE t2.product_id IS NULL
            `);
            nextProductId = nextIdRes.rows[0].next_id;
        }

        await pool.query(
            'INSERT INTO category (category_id, category_name) VALUES ($1, $2) ON CONFLICT (category_id) DO NOTHING',
            [catId, `Category ${catId}`]
        );

        const result = await pool.query(
            'INSERT INTO product (product_id, product_name, stock, price, category_id) VALUES ($1, $2, $3, $4, $5) RETURNING *',
            [nextProductId, product_name.trim(), stockNum, priceNum, catId]
        );

        await pool.query(`
            SELECT setval(
                pg_get_serial_sequence('product', 'product_id'),
                COALESCE((SELECT MAX(product_id) FROM product), 0) + 1,
                false
            )
        `);

        await pool.query('COMMIT');
        res.json({ success: true, message: 'Product added successfully!', product: result.rows[0] });
    } catch (err) {
        await pool.query('ROLLBACK');
        res.status(500).json({ success: false, error: err.detail || err.message });
    }
});

// 5. API para mag-UPDATE ng produkto
app.put('/api/inventory/:id', async (req, res) => {
    const { id } = req.params;
    const { product_name, stock, price, category_id } = req.body;
    const catId = parseInt(category_id, 10) || 1;
    const stockNum = parseInt(stock, 10);
    const priceNum = parseFloat(price);

    try {
        await pool.query('BEGIN');

        await pool.query(
            'INSERT INTO category (category_id, category_name) VALUES ($1, $2) ON CONFLICT (category_id) DO NOTHING',
            [catId, `Category ${catId}`]
        );

        await pool.query(
            'UPDATE product SET product_name = $1, stock = $2, price = $3, category_id = $4 WHERE product_id = $5',
            [product_name.trim(), stockNum, priceNum, catId, id]
        );

        await pool.query('COMMIT');
        res.json({ success: true, message: 'Product updated successfully!' });
    } catch (err) {
        await pool.query('ROLLBACK');
        res.status(500).json({ success: false, error: err.detail || err.message });
    }
});

// 6. API para mag-DELETE ng produkto
app.delete('/api/inventory/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('BEGIN');

        const prodRes = await pool.query(
            'SELECT category_id FROM product WHERE product_id = $1',
            [id]
        );

        if (prodRes.rows.length === 0) {
            await pool.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Product not found!' });
        }

        const catId = prodRes.rows[0].category_id;

        await pool.query('DELETE FROM product WHERE product_id = $1', [id]);

        if (catId) {
            await pool.query(
                `DELETE FROM category 
                 WHERE category_id = $1 
                 AND NOT EXISTS (SELECT 1 FROM product WHERE category_id = $1)`,
                [catId]
            );
        }

        await pool.query('COMMIT');
        res.json({ success: true, message: 'Product deleted successfully!' });
    } catch (err) {
        await pool.query('ROLLBACK');
        res.status(400).json({
            success: false,
            message: 'Cannot delete product because it already has sales/order records!'
        });
    }
});

// 7. API para sa Checkout / Order Process
app.post('/api/checkout', async (req, res) => {
    const { product_id, quantity_sold, username } = req.body;
    try {
        await pool.query('BEGIN');

        const prodCheck = await pool.query('SELECT stock, price FROM product WHERE product_id = $1', [product_id]);
        if (prodCheck.rows.length === 0) {
            await pool.query('ROLLBACK');
            return res.json({ success: false, message: 'Product not found!' });
        }

        const currentStock = prodCheck.rows[0].stock;
        const price = prodCheck.rows[0].price;

        if (currentStock < quantity_sold) {
            await pool.query('ROLLBACK');
            return res.json({ success: false, message: `Low stock! Only ${currentStock} left.` });
        }

        const buyerName = username || 'Walk-in Customer';
        let activeCustomerId;
        const custCheck = await pool.query('SELECT customer_id FROM customer WHERE LOWER(customer_name) = LOWER($1)', [buyerName]);

        if (custCheck.rows.length > 0) {
            activeCustomerId = custCheck.rows[0].customer_id;
        } else {
            const newCust = await pool.query('INSERT INTO customer (customer_name) VALUES ($1) RETURNING customer_id', [buyerName]);
            activeCustomerId = newCust.rows[0].customer_id;
        }

        const total_price = price * quantity_sold;

        const orderResult = await pool.query(
            'INSERT INTO orders (customer_id, order_date) VALUES ($1, NOW()) RETURNING order_id',
            [activeCustomerId]
        );
        const order_id = orderResult.rows[0].order_id;

        await pool.query(
            'INSERT INTO order_line (order_id, product_id, quantity, subtotal) VALUES ($1, $2, $3, $4)',
            [order_id, product_id, quantity_sold, total_price]
        );

        await pool.query(
            'INSERT INTO payment (order_id, amount, payment_status) VALUES ($1, $2, $3)',
            [order_id, total_price, 'Completed']
        );

        await pool.query('UPDATE product SET stock = stock - $1 WHERE product_id = $2', [quantity_sold, product_id]);

        await pool.query('COMMIT');
        res.json({ success: true, message: 'Purchase successful!' });
    } catch (err) {
await pool.query('ROLLBACK');
res.status(500).json({ success: false, error: err.message });
}
});
// 8. API para mag-CANCEL ng Order at ibalik ang Stock
app.delete('/api/orders/:id', async (req, res) => {
const { id } = req.params;
try {
await pool.query('BEGIN');
const lineRes = await pool.query('SELECT product_id, quantity FROM order_line WHERE order_id = $1', [id]);
if (lineRes.rows.length === 0) {
await pool.query('ROLLBACK');
return res.status(404).json({ success: false, message: 'Order not found!' });
}
for (const item of lineRes.rows) {
await pool.query('UPDATE product SET stock = stock + $1 WHERE product_id = $2', [item.quantity, item.product_id]);
}
await pool.query('DELETE FROM payment WHERE order_id = $1', [id]);
await pool.query('DELETE FROM order_line WHERE order_id = $1', [id]);
await pool.query('DELETE FROM orders WHERE order_id = $1', [id]);
await pool.query('COMMIT');
res.json({ success: true, message: 'Order cancelled and stock restored!' });
} catch (err) {
await pool.query('ROLLBACK');
res.status(500).json({ success: false, message: err.message });
}
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));