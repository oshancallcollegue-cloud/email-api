require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const { Resend } = require('resend');

const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 5000;

// Enable CORS
app.use(cors());

// Body parser limits increased for handling large email designs and HTML structures
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// In-Memory Fallback Storage (in case MongoDB is offline)
let memoryTemplates = [];
let memoryApiKeys = [];
let mongoConnected = false;

// Connect to MongoDB with a short timeout to fail fast if offline
const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/email-builder';
mongoose.connect(mongoUri, {
  serverSelectionTimeoutMS: 2000 // 2 seconds timeout
})
  .then(() => {
    console.log('Successfully connected to MongoDB.');
    mongoConnected = true;
  })
  .catch((err) => {
    console.error('MongoDB connection error:', err.message);
    console.log('--- FALLBACK NOTICE ---');
    console.log('MongoDB is offline or not installed. The backend will run using an IN-MEMORY store.');
    console.log('Saved templates will persist as long as the server is running.');
    console.log('-----------------------');
    mongoConnected = false;
  });

// Handle connection events to dynamically update mongoConnected flag
mongoose.connection.on('connected', () => { mongoConnected = true; });
mongoose.connection.on('disconnected', () => { mongoConnected = false; });

// Template Schema & Model (Query buffering disabled so Mongoose fails immediately if offline)
const templateSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Template name is required'],
      trim: true
    },
    designJson: {
      type: Object,
      required: [true, 'Design JSON configuration is required']
    },
    htmlOutput: {
      type: String,
      required: [true, 'Exported HTML output is required']
    }
  },
  { 
    timestamps: true,
    bufferCommands: false // Disable buffering so calls fail immediately if MongoDB is not connected
  }
);

const Template = mongoose.model('Template', templateSchema);

// API Key Schema & Model
const apiKeySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'API Key name is required'],
      trim: true
    },
    keyHash: {
      type: String,
      required: true,
      unique: true
    },
    keyPreview: {
      type: String,
      required: true
    },
    rawKey: {
      type: String,
      required: true
    },
    lastUsedAt: {
      type: Date
    }
  },
  { 
    timestamps: true,
    bufferCommands: false
  }
);

const ApiKey = mongoose.model('ApiKey', apiKeySchema);

// --- REST API ROUTES ---

// 1. POST /api/templates - Save a new email template
app.post('/api/templates', async (req, res) => {
  try {
    const { name, designJson, htmlOutput } = req.body;
    if (!name || !designJson || !htmlOutput) {
      return res.status(400).json({ error: 'Missing required fields: name, designJson, or htmlOutput' });
    }

    if (mongoConnected) {
      try {
        const newTemplate = new Template({ name, designJson, htmlOutput });
        const savedTemplate = await newTemplate.save();
        return res.status(201).json(savedTemplate);
      } catch (dbError) {
        console.error('MongoDB save failed, falling back to memory store:', dbError.message);
      }
    }

    // In-memory fallback
    const id = new mongoose.Types.ObjectId().toString();
    const newMemoryTemplate = {
      _id: id,
      name,
      designJson,
      htmlOutput,
      createdAt: new Date(),
      updatedAt: new Date(),
      isInMemory: true
    };
    memoryTemplates.push(newMemoryTemplate);
    res.status(201).json(newMemoryTemplate);
  } catch (error) {
    console.error('Error saving template:', error);
    res.status(500).json({ error: 'Internal Server Error while saving template' });
  }
});

// 2. GET /api/templates - List all saved templates (returns only metadata)
app.get('/api/templates', async (req, res) => {
  try {
    if (mongoConnected) {
      try {
        const templates = await Template.find()
          .select('name createdAt updatedAt')
          .sort({ updatedAt: -1 });
        return res.json(templates);
      } catch (dbError) {
        console.error('MongoDB fetch failed, falling back to memory store:', dbError.message);
      }
    }

    // In-memory fallback (return only metadata)
    const list = memoryTemplates.map(t => ({
      _id: t._id,
      name: t.name,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      isInMemory: true
    })).sort((a, b) => b.updatedAt - a.updatedAt);
    res.json(list);
  } catch (error) {
    console.error('Error listing templates:', error);
    res.status(500).json({ error: 'Internal Server Error while fetching templates list' });
  }
});

// 3. GET /api/templates/:id - Load specific template details
app.get('/api/templates/:id', async (req, res) => {
  try {
    const id = req.params.id;

    if (mongoConnected && mongoose.Types.ObjectId.isValid(id)) {
      try {
        const template = await Template.findById(id);
        if (template) {
          return res.json(template);
        }
      } catch (dbError) {
        console.error('MongoDB fetch by ID failed, trying memory store:', dbError.message);
      }
    }

    // Check in-memory store
    const memTemplate = memoryTemplates.find(t => t._id === id);
    if (!memTemplate) {
      return res.status(404).json({ error: 'Template not found' });
    }
    res.json(memTemplate);
  } catch (error) {
    console.error('Error fetching template details:', error);
    res.status(500).json({ error: 'Internal Server Error while fetching template' });
  }
});

// 4. PUT /api/templates/:id - Update an existing template
app.put('/api/templates/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const { name, designJson, htmlOutput } = req.body;
    
    if (!name && !designJson && !htmlOutput) {
      return res.status(400).json({ error: 'No fields provided to update' });
    }

    if (mongoConnected && mongoose.Types.ObjectId.isValid(id)) {
      try {
        const updatedTemplate = await Template.findByIdAndUpdate(
          id,
          { name, designJson, htmlOutput },
          { new: true, runValidators: true }
        );
        if (updatedTemplate) {
          return res.json(updatedTemplate);
        }
      } catch (dbError) {
        console.error('MongoDB update failed, trying memory store:', dbError.message);
      }
    }

    // Update in-memory template
    const memIndex = memoryTemplates.findIndex(t => t._id === id);
    if (memIndex === -1) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const current = memoryTemplates[memIndex];
    const updatedMemTemplate = {
      ...current,
      name: name !== undefined ? name : current.name,
      designJson: designJson !== undefined ? designJson : current.designJson,
      htmlOutput: htmlOutput !== undefined ? htmlOutput : current.htmlOutput,
      updatedAt: new Date()
    };

    memoryTemplates[memIndex] = updatedMemTemplate;
    res.json(updatedMemTemplate);
  } catch (error) {
    console.error('Error updating template:', error);
    res.status(500).json({ error: 'Internal Server Error while updating template' });
  }
});

// 5. DELETE /api/templates/:id - Remove a template from storage
app.delete('/api/templates/:id', async (req, res) => {
  try {
    const id = req.params.id;
    let deleted = false;

    if (mongoConnected && mongoose.Types.ObjectId.isValid(id)) {
      try {
        const deletedTemplate = await Template.findByIdAndDelete(id);
        if (deletedTemplate) {
          deleted = true;
        }
      } catch (dbError) {
        console.error('MongoDB delete failed, trying memory store:', dbError.message);
      }
    }

    // Always ensure we clean from memory store too
    const memIndex = memoryTemplates.findIndex(t => t._id === id);
    if (memIndex !== -1) {
      memoryTemplates.splice(memIndex, 1);
      deleted = true;
    }

    if (!deleted) {
      return res.status(404).json({ error: 'Template not found' });
    }

    res.json({ message: 'Template successfully deleted', id });
  } catch (error) {
    console.error('Error deleting template:', error);
    res.status(500).json({ error: 'Internal Server Error while deleting template' });
  }
});

// 6. POST /api/send - Securely transmit visual HTML to recipients
app.post('/api/send', async (req, res) => {
  try {
    const { to, subject, html } = req.body;

    if (!to || !subject || !html) {
      return res.status(400).json({ error: 'Missing required parameters: to, subject, or html content' });
    }

    const apiKey = process.env.RESEND_API_KEY;
    const isMockMode = !apiKey || apiKey === '' || apiKey.includes('your_api_key_here');

    if (isMockMode) {
      // Premium logs highlighting email structure in development
      console.log('\n=================== [MOCK EMAIL OUTBOUND] ===================');
      console.log(`TO:      ${to}`);
      console.log(`SUBJECT: ${subject}`);
      console.log(`HTML SIZE: ${(html.length / 1024).toFixed(2)} KB`);
      console.log('------------------------------------------------------------');
      console.log(html.substring(0, 500) + '\n... [HTML truncated for console clarity]');
      console.log('============================================================\n');

      return res.json({
        success: true,
        mock: true,
        message: 'Email processed successfully in local development (Mock Mode). The outbound HTML structure was printed to your backend server logs.'
      });
    }

    // Configure Resend client
    const resend = new Resend(apiKey);
    const sender = 'onboarding@resend.dev';

    const { data, error } = await resend.emails.send({
      from: `No-Code Editor <${sender}>`,
      to,
      subject,
      html
    });

    if (error) {
      console.error('Resend service returned error details:', error);
      return res.status(400).json({ error: error.message });
    }

    res.json({
      success: true,
      message: 'Email delivered successfully via Resend API!',
      id: data.id
    });
  } catch (error) {
    console.error('Failure inside send route:', error);
    res.status(500).json({ error: 'Internal Server Error during email delivery operations' });
  }
});

// --- API KEYS & DEVELOPER PUBLIC API ---

// 7. GET /api/keys - Retrieve list of API Key metadata
app.get('/api/keys', async (req, res) => {
  try {
    if (mongoConnected) {
      const keys = await ApiKey.find({}, '-keyHash'); // Exclude only keyHash, return rawKey
      return res.json(keys);
    }
    // Memory store fallback
    const sanitisedKeys = memoryApiKeys.map(({ _id, name, keyPreview, rawKey, createdAt, lastUsedAt }) => ({ _id, name, keyPreview, rawKey, createdAt, lastUsedAt }));
    res.json(sanitisedKeys);
  } catch (error) {
    console.error('Error fetching API keys:', error);
    res.status(500).json({ error: 'Internal Server Error while fetching API keys' });
  }
});

// 8. POST /api/keys - Generate a new secure API key
app.post('/api/keys', async (req, res) => {
  try {
    const { name } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'API Key name is required' });
    }

    // Generate random secure token key
    const rawKey = 'codos_' + crypto.randomBytes(24).toString('hex');
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPreview = `codos_••••••••••••${rawKey.slice(-5)}`;

    if (mongoConnected) {
      const newKey = new ApiKey({ name, keyHash, keyPreview, rawKey });
      const savedKey = await newKey.save();
      return res.status(201).json({
        _id: savedKey._id,
        name: savedKey.name,
        createdAt: savedKey.createdAt,
        keyPreview: savedKey.keyPreview,
        rawKey: savedKey.rawKey,
        apiKey: rawKey // Raw key is only returned ONCE!
      });
    }

    // Memory store fallback
    const _id = new mongoose.Types.ObjectId().toString();
    const newMemoryKey = {
      _id,
      name,
      keyHash,
      keyPreview,
      rawKey,
      createdAt: new Date(),
      lastUsedAt: null
    };
    memoryApiKeys.push(newMemoryKey);

    res.status(201).json({
      _id,
      name,
      createdAt: newMemoryKey.createdAt,
      keyPreview,
      rawKey,
      apiKey: rawKey // Raw key is only returned ONCE!
    });
  } catch (error) {
    console.error('Error generating API key:', error);
    res.status(500).json({ error: 'Internal Server Error while generating API key' });
  }
});

// 9. DELETE /api/keys/:id - Revoke/delete an API key
app.delete('/api/keys/:id', async (req, res) => {
  try {
    const { id } = req.params;
    let deleted = false;

    if (mongoConnected) {
      try {
        const deletedKey = await ApiKey.findByIdAndDelete(id);
        if (deletedKey) deleted = true;
      } catch (dbError) {
        console.error('MongoDB key delete failed:', dbError.message);
      }
    }

    const memIndex = memoryApiKeys.findIndex(k => k._id === id);
    if (memIndex !== -1) {
      memoryApiKeys.splice(memIndex, 1);
      deleted = true;
    }

    if (!deleted) {
      return res.status(404).json({ error: 'API Key not found' });
    }

    res.json({ message: 'API Key successfully revoked', id });
  } catch (error) {
    console.error('Error deleting API key:', error);
    res.status(500).json({ error: 'Internal Server Error while deleting API key' });
  }
});

// API Key authentication middleware
const authenticateApiKey = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header. Expected Bearer Token.' });
  }

  const token = authHeader.split(' ')[1];
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

  let keyObj = null;

  if (mongoConnected) {
    try {
      keyObj = await ApiKey.findOne({ keyHash: hashedToken });
      if (keyObj) {
        keyObj.lastUsedAt = new Date();
        await keyObj.save();
      }
    } catch (dbError) {
      console.error('API key auth DB lookup failed:', dbError.message);
    }
  }

  if (!keyObj) {
    // Fallback to memory search
    const memKey = memoryApiKeys.find(k => k.keyHash === hashedToken);
    if (memKey) {
      memKey.lastUsedAt = new Date();
      keyObj = memKey;
    }
  }

  if (!keyObj) {
    return res.status(403).json({ error: 'Unauthorized: Invalid API Key.' });
  }

  req.apiKeyMetadata = keyObj;
  next();
};

// 10. POST /api/public/send - Programmatically send a visual template using dynamic variables
app.post('/api/public/send', authenticateApiKey, async (req, res) => {
  try {
    const { templateId, templateName, to, subject, variables } = req.body;

    if ((!templateId && !templateName) || !to || !subject) {
      return res.status(400).json({ error: 'Missing required parameters: templateId or templateName, to, and subject' });
    }

    // Retrieve template design
    let template = null;

    if (templateId) {
      // Lookup by ID
      if (mongoConnected) {
        try {
          template = await Template.findById(templateId);
        } catch (dbError) {
          console.error('MongoDB template ID lookup failed:', dbError.message);
        }
      }
      if (!template) {
        template = memoryTemplates.find(t => t._id === templateId);
      }
    } else if (templateName) {
      // Lookup by Name (case-insensitive exact match)
      if (mongoConnected) {
        try {
          template = await Template.findOne({ name: { $regex: new RegExp(`^${templateName}$`, 'i') } });
        } catch (dbError) {
          console.error('MongoDB template Name lookup failed:', dbError.message);
        }
      }
      if (!template) {
        template = memoryTemplates.find(t => t.name.toLowerCase() === templateName.toLowerCase());
      }
    }

    if (!template) {
      return res.status(404).json({ 
        error: `Template not found. Checked ${templateId ? `ID: '${templateId}'` : `Name: '${templateName}'`}.` 
      });
    }

    // Dynamic Variables Replacement Engine
    let finalHtml = template.htmlOutput;
    const variablesApplied = {};
    if (variables && typeof variables === 'object') {
      for (const [key, value] of Object.entries(variables)) {
        const placeholderStr = `{{${key}}}`;
        // Only replace if the placeholder exists in the template HTML structure
        if (finalHtml.includes(placeholderStr)) {
          const placeholder = new RegExp(`{{${key}}}`, 'g');
          finalHtml = finalHtml.replace(placeholder, value);
          variablesApplied[key] = value;
        }
      }
    }

    const apiKey = process.env.RESEND_API_KEY;
    const isMockMode = !apiKey || apiKey === '' || apiKey.includes('your_api_key_here');

    if (isMockMode) {
      console.log('\n=================== [PUBLIC API OUTBOUND - MOCK] ===================');
      console.log(`API KEY NAME: ${req.apiKeyMetadata.name}`);
      console.log(`TO:           ${to}`);
      console.log(`SUBJECT:      ${subject}`);
      console.log('VARIABLES USED:', variablesApplied);
      console.log('------------------------------------------------------------');
      console.log(finalHtml.substring(0, 500) + '\n... [HTML truncated for console clarity]');
      console.log('============================================================\n');

      return res.json({
        success: true,
        mock: true,
        message: 'API Call processed successfully in local development (Mock Mode). Outbound parsed HTML was output to server terminal logs.',
        variablesApplied: variablesApplied
      });
    }

    // Resend Delivery
    const resend = new Resend(apiKey);
    const sender = 'onboarding@resend.dev';

    const { data, error } = await resend.emails.send({
      from: `No-Code Editor <${sender}>`,
      to,
      subject,
      html: finalHtml
    });

    if (error) {
      console.error('Public Send API - Resend service returned error details:', error);
      return res.status(400).json({ error: error.message });
    }

    res.json({
      success: true,
      message: 'Email delivered successfully via Public API!',
      id: data.id,
      variablesApplied: variablesApplied
    });
  } catch (error) {
    console.error('Failure inside public send API route:', error);
    res.status(500).json({ error: 'Internal Server Error during API email sending operations' });
  }
});

// Start listening for connections — only when run directly (local dev).
// On Vercel we export the app instead (see api/index.js), so we don't call listen.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Backend server successfully listening on port: ${PORT}`);
    console.log(`API endpoints accessible under http://localhost:${PORT}/api`);
  });
}

module.exports = app;
