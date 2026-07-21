import express from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
// @ts-ignore
import mammoth from "mammoth";

dotenv.config();

const app = express();
const PORT = 3000;
const DB_FILE = path.join(process.cwd(), "data", "designations.json");

// Ensure data directory exists
const dataDir = path.join(process.cwd(), "data");
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Ensure uploads directory exists
const uploadsDir = path.join(dataDir, "uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Ensure database file exists
if (!fs.existsSync(DB_FILE)) {
  fs.writeFileSync(DB_FILE, JSON.stringify([], null, 2), "utf8");
}

app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ limit: "100mb", extended: true }));

// Configure Multer for file uploads (in-memory storage)
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB limit
});

// Helper to read database
function readDB() {
  try {
    const data = fs.readFileSync(DB_FILE, "utf8");
    return JSON.parse(data);
  } catch (error) {
    console.error("Error reading DB:", error);
    return [];
  }
}

// Helper to write database
function writeDB(data: any) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), "utf8");
  } catch (error) {
    console.error("Error writing DB:", error);
  }
}

// API Routes

// 1. Get all designations
app.get("/api/designations", (req, res) => {
  res.json(readDB());
});

// 2. Create/Add new designation
app.post("/api/designations", (req, res) => {
  const newDesignation = req.body;
  if (!newDesignation.oficioNumero) {
    return res.status(400).json({ error: "Número de oficio es requerido" });
  }

  const db = readDB();
  // Generate high quality unique ID if not provided (collision resistant)
  if (!newDesignation.id) {
    newDesignation.id = "designation-" + Date.now() + "-" + Math.random().toString(36).substring(2, 9);
  }
  newDesignation.createdAt = new Date().toISOString();

  // Helper to determine if an office number is a placeholder/generic (e.g. s/n, _____, template drafts)
  const isPlaceholderOficio = (oficio: string) => {
    if (!oficio) return true;
    const clean = oficio.trim().toLowerCase();
    return (
      clean === "" ||
      clean === "s/n" ||
      clean === "sn" ||
      clean === "sin numero" ||
      clean.includes("pend") ||
      clean.includes("______") ||
      clean.length < 5
    );
  };

  const isGeneric = isPlaceholderOficio(newDesignation.oficioNumero);

  // Look for duplicate and update if exists or append
  const existingIdx = db.findIndex((d: any) => {
    if (d.id === newDesignation.id) return true;
    // Only match on oficioNumero if it is not a placeholder/generic
    if (!isGeneric && d.oficioNumero && d.oficioNumero.toLowerCase().trim() === newDesignation.oficioNumero.toLowerCase().trim()) {
      return true;
    }
    return false;
  });

  if (existingIdx !== -1) {
    db[existingIdx] = { ...db[existingIdx], ...newDesignation };
  } else {
    db.push(newDesignation);
  }

  writeDB(db);
  res.status(201).json(newDesignation);
});

// 3. Update existing designation
app.put("/api/designations/:id", (req, res) => {
  const { id } = req.params;
  const updatedData = req.body;
  const db = readDB();

  const idx = db.findIndex((d: any) => d.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: "Designación no encontrada" });
  }

  db[idx] = { ...db[idx], ...updatedData };
  writeDB(db);
  res.json(db[idx]);
});

// 4. Delete designation
app.delete("/api/designations/:id", (req, res) => {
  const { id } = req.params;
  const db = readDB();

  const filtered = db.filter((d: any) => d.id !== id);
  if (filtered.length === db.length) {
    return res.status(404).json({ error: "Designación no encontrada" });
  }

  writeDB(filtered);
  res.json({ message: "Designación eliminada exitosamente" });
});

// 4b. Download original file of a designation
app.get("/api/designations/download/:id", (req, res) => {
  const { id } = req.params;
  const db = readDB();

  const item = db.find((d: any) => d.id === id);
  if (!item) {
    return res.status(404).json({ error: "Designación no encontrada" });
  }

  if (!item.originalFile || !item.originalFile.savedName) {
    return res.status(404).json({ error: "Esta designación no tiene un archivo original guardado" });
  }

  const filePath = path.join(uploadsDir, item.originalFile.savedName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "El archivo original no se encuentra físicamente en el servidor" });
  }

  res.download(filePath, item.originalFile.originalName, (err) => {
    if (err) {
      console.error("Error al descargar el archivo:", err);
      if (!res.headersSent) {
        res.status(500).json({ error: "Ocurrió un error al descargar el archivo" });
      }
    }
  });
});

// Helper to call Gemini with robust retry and exponential backoff
async function generateContentWithRetry(ai: any, params: any, maxRetries = 5) {
  let attempt = 0;
  let currentDelay = 2000; // start with 2 seconds

  while (attempt < maxRetries) {
    try {
      return await ai.models.generateContent(params);
    } catch (error: any) {
      attempt++;
      console.error(`Gemini analysis attempt ${attempt}/${maxRetries} failed with error:`, error);
      
      const errorStr = typeof error === "string" ? error : (error.message || JSON.stringify(error) || "");
      const isRateLimit = errorStr.includes("429") || errorStr.toLowerCase().includes("quota") || errorStr.includes("RESOURCE_EXHAUSTED") || error.status === 429 || error.code === 429;
      const isUnavailable = errorStr.includes("503") || errorStr.includes("UNAVAILABLE") || errorStr.toLowerCase().includes("overloaded") || errorStr.toLowerCase().includes("demand") || error.status === 503 || error.code === 503;

      if ((isRateLimit || isUnavailable) && attempt < maxRetries) {
        let sleepTime = currentDelay;
        
        // Parse "Please retry in X.Xs" from the error message if present
        const retryMatch = errorStr.match(/retry in\s+([0-9.]+)\s*s/i) || errorStr.match(/retryDelay\s*:\s*["']?([0-9.]+)\s*s?/i);
        if (retryMatch) {
          const parsedSeconds = parseFloat(retryMatch[1]);
          if (!isNaN(parsedSeconds)) {
            // Wait for the requested duration + 1.5s safety buffer + jitter
            sleepTime = (parsedSeconds * 1000) + 1500;
            console.log(`Parsed recommended wait time from error: ${parsedSeconds}s. Custom sleep duration set to: ${(sleepTime / 1000).toFixed(2)}s`);
          }
        }

        // Add random jitter to prevent thundering herd
        const jitter = Math.random() * 800;
        const totalSleep = sleepTime + jitter;

        console.warn(`[Gemini Retry] Rate limited or server busy. Sleeping for ${totalSleep.toFixed(0)}ms before attempt ${attempt + 1}/${maxRetries}...`);
        await new Promise((resolve) => setTimeout(resolve, totalSleep));
        
        // Double the default delay for subsequent retries if we didn't match a specific wait time
        if (!retryMatch) {
          currentDelay *= 2;
        }
      } else {
        throw error;
      }
    }
  }
  throw new Error("Se superó el número máximo de reintentos para la API de Gemini.");
}

// Helper to normalize Alcaldia names
function normalizeAlcaldiaOnServer(name: string): string | null {
  if (!name) return null;
  // Basic normalization: remove accents, lowercase
  const clean = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  
  if (clean.includes("alvaro obregon")) return "ÁLVARO OBREGÓN";
  if (clean.includes("azcapotzalco")) return "AZCAPOTZALCO";
  if (clean.includes("benito juarez")) return "BENITO JUÁREZ";
  if (clean.includes("coyoacan")) return "COYOACÁN";
  if (clean.includes("cuajimalpa")) return "CUAJIMALPA DE MORELOS";
  if (clean.includes("cuauhtemoc")) return "CUAUHTÉMOC";
  if (clean.includes("gustavo a madero") || clean.includes("gustavo a. madero") || clean.includes("gustavo adolfo madero")) return "GUSTAVO A. MADERO";
  if (clean.includes("iztacalco")) return "IZTACALCO";
  if (clean.includes("iztapalapa")) return "IZTAPALAPA";
  if (clean.includes("magdalena contreras")) return "MAGDALENA CONTRERAS";
  if (clean.includes("miguel hidalgo")) return "MIGUEL HIDALGO";
  if (clean.includes("milpa alta")) return "MILPA ALTA";
  if (clean.includes("tlahuac")) return "TLÁHUAC";
  if (clean.includes("tlalpan")) return "TLALPAN";
  if (clean.includes("venustiano carranza")) return "VENUSTIANO CARRANZA";
  if (clean.includes("xochimilco")) return "XOCHIMILCO";
  
  return null;
}

// Fallback heuristic extraction for when Gemini hits quota / rate limits
function heuristicDocumentAnalysis(originalName: string, text: string, errorDetail: string): any {
  // 1. Try to extract an oficio number from text or filename
  let oficioNumero = "";
  const textOficioMatch = text.match(/(SCG[\/\-][a-zA-Z0-9\/\-]+)/i);
  if (textOficioMatch) {
    oficioNumero = textOficioMatch[1].toUpperCase().replace(/-/g, "/").trim();
  } else {
    const numMatch = originalName.match(/(\d+)/);
    if (numMatch) {
      oficioNumero = `SCG/DCC/CE/${numMatch[1]}/2026`;
    } else {
      oficioNumero = "S/N-" + Math.random().toString(36).substring(2, 7).toUpperCase();
    }
  }

  // 2. Try to extract date
  let fechaOficio = "2026-02-06"; // Default placeholder
  const dateMatch = text.match(/(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (dateMatch) {
    fechaOficio = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
  } else {
    const months: { [key: string]: string } = {
      enero: "01", febrero: "02", marzo: "03", abril: "04", mayo: "05", junio: "06",
      julio: "07", agosto: "08", septiembre: "09", octubre: "10", noviembre: "11", diciembre: "12"
    };
    const writtenDateMatch = text.match(/(\d{1,2})\s+de\s+([a-zA-Z]+)\s+de\s+(202\d)/i);
    if (writtenDateMatch) {
      const day = writtenDateMatch[1].padStart(2, "0");
      const monthWord = writtenDateMatch[2].toLowerCase();
      const year = writtenDateMatch[3];
      if (months[monthWord]) {
        fechaOficio = `${year}-${months[monthWord]}-${day}`;
      }
    }
  }

  // 3. Extract alcaldia
  let alcaldia = "GENERAL";
  const alcaldiaFromFilename = normalizeAlcaldiaOnServer(originalName);
  if (alcaldiaFromFilename) {
    alcaldia = alcaldiaFromFilename;
  } else {
    const alcaldiaFromText = normalizeAlcaldiaOnServer(text);
    if (alcaldiaFromText) {
      alcaldia = alcaldiaFromText;
    }
  }

  // 4. Extract emails
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const correosMencionados = Array.from(new Set(text.match(emailRegex) || []));

  // 5. Extract designated person name (looking for C. [Nombre])
  let designadoNombre = "";
  const designatedMatch = text.match(/(?:asignado al C\.|designado al C\.|asignar al C\.|C\.)\s+([A-ZÁÉÍÓÚÑa-záéíóúñ'\s]{8,35})/i) 
    || text.match(/Persona Contralora Ciudadana(?:\s+titular)?\s+(?:C\.)?\s+([A-ZÁÉÍÓÚÑa-záéíóúñ'\s]{8,35})/i);
  if (designatedMatch) {
    designadoNombre = designatedMatch[1].replace(/\r?\n|\r/g, " ").replace(/\s+/g, " ").trim().toUpperCase();
  } else {
    // Try word-based search in the filename as a fallback for name
    const cleanFilename = originalName.replace(/[\d_\-\.]/g, " ").replace(/\b(docx|pdf|txt|png|jpg|jpeg|doc|asignacion|oficio)\b/gi, "").trim();
    if (cleanFilename.length > 8) {
      designadoNombre = cleanFilename.toUpperCase();
    } else {
      designadoNombre = "POR DEFINIR (EDICIÓN MANUAL)";
    }
  }

  // 6. Extract suplente
  let suplenteNombre = "";
  const suplenteMatch = text.match(/(?:suplente|en calidad de suplente)\s+(?:al C\.|el C\.)?\s+([A-ZÁÉÍÓÚÑa-záéíóúñ'\s]{8,35})/i);
  if (suplenteMatch) {
    suplenteNombre = suplenteMatch[1].replace(/\r?\n|\r/g, " ").replace(/\s+/g, " ").trim().toUpperCase();
  } else {
    suplenteNombre = "SIN SUPLENTE REGISTRADO";
  }

  // 7. Committee / Organo Colegiado
  let organoColegiado = "";
  const committeeMatch = text.match(/(Comité\s+de\s+[A-ZÁÉÍÓÚÑa-záéíóúñ'\s,]{10,80}|Subcomité\s+de\s+[A-ZÁÉÍÓÚÑa-záéíóúñ'\s,]{10,80}|Consejo\s+[A-ZÁÉÍÓÚÑa-záéíóúñ'\s,]{10,80})/i);
  if (committeeMatch) {
    organoColegiado = committeeMatch[1].replace(/\r?\n|\r/g, " ").replace(/\s+/g, " ").trim().toUpperCase();
  } else {
    organoColegiado = `COMITÉ DE ADQUISICIONES, ARRENDAMIENTOS Y SERVICIOS DE LA ALCALDÍA ${alcaldia}`;
  }

  const fechaInicio = fechaOficio;
  const fechaFin = `${fechaOficio.substring(0, 4)}-12-31`;

  // 8. Firmante
  let firmanteNombre = "DIRECCIÓN DE CONTRALORÍAS CIUDADANAS";
  let firmanteCargo = "DIRECTOR(A)";
  const firmanteMatch = text.match(/(?:Firma|Atentamente|Suscribe)\s*,?\s+(?:la\s+)?(?:C\.)?\s*([A-ZÁÉÍÓÚÑ\s]{8,35})/i);
  if (firmanteMatch) {
    firmanteNombre = firmanteMatch[1].trim().toUpperCase();
  }

  const errorString = typeof errorDetail === "string" ? errorDetail : JSON.stringify(errorDetail);
  const isQuota = errorString.includes("429") || errorString.toLowerCase().includes("quota") || errorString.includes("RESOURCE_EXHAUSTED");

  const fallbackReason = isQuota 
    ? "⚠️ LÍMITE DE CUOTA DE IA: El análisis inteligente de Gemini superó el límite de peticiones permitidas (20 por día en plan gratuito). Se ha utilizado el Extractor Heurístico Local de Emergencia para analizar el texto. Por favor revise, complete y valide este registro manualmente." 
    : `⚠️ FALLA TEMPORAL DE IA: El servidor de Gemini está experimentando alta demanda o saturación temporal. Se activó el Extractor Heurístico Local de Emergencia para procesar el archivo. Por favor valide los datos y complete manualmente.`;

  return {
    oficioNumero,
    fechaOficio,
    alcaldia,
    destinatarioNombre: `ALCALDE(SA) DE ${alcaldia}`,
    destinatarioCargo: "ALCALDE(SA)",
    designadoNombre,
    suplenteNombre,
    organoColegiado,
    fechaInicio,
    fechaFin,
    firmanteNombre,
    firmanteCargo,
    correosMencionados,
    resumen: fallbackReason,
    aiAnalysisFailed: true,
  };
}

// 5. Analyze PDF or Image file using Gemini
app.post("/api/designations/analyze", upload.single("file"), async (req, res) => {
  let extractedTextForFallback = "";
  const originalName = req.file?.originalname || "";
  let originalFileData: any = null;

  try {
    if (!req.file) {
      return res.status(400).json({ error: "No se proporcionó ningún archivo" });
    }

    // Save the original file to uploads folder
    const fileExtension = path.extname(originalName);
    const baseName = path.basename(originalName, fileExtension).replace(/[^a-zA-Z0-9_\-]/g, "_");
    const savedName = `${Date.now()}_${baseName}${fileExtension}`;
    const savedPath = path.join(uploadsDir, savedName);
    fs.writeFileSync(savedPath, req.file.buffer);

    originalFileData = {
      savedName,
      originalName,
      mimeType: req.file.mimetype,
      size: req.file.size
    };

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ error: "La clave API de Gemini no está configurada en los secretos de la aplicación" });
    }

    const ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });

    const isWord = originalName.toLowerCase().endsWith(".docx") || originalName.toLowerCase().endsWith(".doc") || req.file.mimetype === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || req.file.mimetype === "application/msword";
    const isTxt = originalName.toLowerCase().endsWith(".txt") || req.file.mimetype === "text/plain";

    const promptText = `
Analiza el siguiente documento oficial de designación (Oficio de Designación de Persona Contralora Ciudadana o similar de la Ciudad de México). 
Por favor, lee con mucho cuidado y extrae la información estructurada que se solicita en el esquema de respuesta. 
Si el documento tiene múltiples páginas, procesa todo el contenido para extraer la información de manera completa.

Instrucciones clave:
- El número de oficio suele tener un formato como SCG/DCC/CE/XXXX/2026.
- Identifica la fecha del oficio (escrita en la parte superior derecha, por ejemplo: '06 de febrero de 2026'). Convierte esta fecha a formato YYYY-MM-DD.
- Identifica la Alcaldía de la Ciudad de México a la que corresponde o va dirigido el oficio (ej: AZCAPOTZALCO, COYOACÁN, BENITO JUÁREZ, ÁLVARO OBREGÓN, etc.). Esto suele venir en el destinatario, el cargo, el órgano colegiado o el cuerpo del texto. Escríbelo en MAYÚSCULAS.
- El destinatario es la persona a quien va dirigido (ej. LIC. NANCY MARLENE NÚÑEZ RESENDIZ, ALCALDESA EN AZCAPOTZALCO).
- Identifica cuidadosamente a la Persona Contralora Ciudadana designada (Titular / Propietario) y su suplente. En estos documentos suele decir algo como: "he asignado al C. [Nombre Titular] y en calidad de suplente al C. [Nombre Suplente], ambos en carácter de Persona Contralora Ciudadana...".
- Identifica el Órgano Colegiado / Comité / Consejo (ej. "Comité de Adquisiciones, Arrendamientos y Prestación de Servicios de la Alcaldía Azcapotzalco", "Subcomité de Obras...", "Consejo Consultivo de Fomento Cooperativo...").
- Identifica el rango de fechas de vigencia (ej. "a partir del 06 de febrero de 2026 y hasta el 31 de diciembre de 2026"). Convierte ambas fechas a formato YYYY-MM-DD.
- Identifica el nombre y cargo de quien firma (ej. LIC. ALEJANDRA SÁNCHEZ DÍAZ, DIRECTORA).
- Extrae la lista de todos los correos electrónicos mencionados en el documento para el envío de información.
- Escribe un breve resumen explicativo del oficio en español (2 o 3 líneas).
    `.trim();

    let contents: any[] = [];
    if (isWord) {
      try {
        const wordResult = await mammoth.extractRawText({ buffer: req.file.buffer });
        const extractedText = wordResult.value;
        if (!extractedText || extractedText.trim().length === 0) {
          throw new Error("El archivo de Word no contiene texto legible.");
        }
        extractedTextForFallback = extractedText;
        contents = [
          `Este es el texto extraído del archivo de Word "${originalName}":\n\n${extractedText}`,
          promptText
        ];
      } catch (wordError: any) {
        console.error("Error extracting text with mammoth:", wordError);
        return res.status(400).json({ error: "No se pudo extraer texto del documento Word. Asegúrate de que sea un archivo .docx (Word moderno) válido. Detalle: " + wordError.message });
      }
    } else if (isTxt) {
      const extractedText = req.file.buffer.toString("utf8");
      extractedTextForFallback = extractedText;
      contents = [
        `Este es el texto del archivo de texto "${originalName}":\n\n${extractedText}`,
        promptText
      ];
    } else {
      contents = [
        {
          inlineData: {
            mimeType: req.file.mimetype,
            data: req.file.buffer.toString("base64"),
          },
        },
        promptText
      ];
    }

    const response = await generateContentWithRetry(ai, {
      model: "gemini-3.5-flash",
      contents: contents,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            oficioNumero: {
              type: Type.STRING,
              description: "Número de oficio completo (ej: SCG/DCC/CE/0139/2026)"
            },
            fechaOficio: {
              type: Type.STRING,
              description: "Fecha de emisión en formato YYYY-MM-DD (ej: 2026-02-06)"
            },
            alcaldia: {
              type: Type.STRING,
              description: "Nombre de la Alcaldía de la CDMX en MAYÚSCULAS (ej: AZCAPOTZALCO, COYOACÁN, BENITO JUÁREZ, ÁLVARO OBREGÓN, etc.)"
            },
            destinatarioNombre: {
              type: Type.STRING,
              description: "Nombre del destinatario"
            },
            destinatarioCargo: {
              type: Type.STRING,
              description: "Cargo del destinatario"
            },
            designadoNombre: {
              type: Type.STRING,
              description: "Nombre de la persona designada titular/propietario"
            },
            suplenteNombre: {
              type: Type.STRING,
              description: "Nombre del suplente designado"
            },
            organoColegiado: {
              type: Type.STRING,
              description: "Nombre completo del órgano colegiado o comité"
            },
            fechaInicio: {
              type: Type.STRING,
              description: "Fecha de inicio de la designación YYYY-MM-DD"
            },
            fechaFin: {
              type: Type.STRING,
              description: "Fecha de fin de la designación YYYY-MM-DD"
            },
            firmanteNombre: {
              type: Type.STRING,
              description: "Nombre de la persona que firma"
            },
            firmanteCargo: {
              type: Type.STRING,
              description: "Cargo de la persona que firma"
            },
            correosMencionados: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Lista de todos los correos de contacto mencionados"
            },
            resumen: {
              type: Type.STRING,
              description: "Resumen breve del oficio de 2-3 líneas"
            }
          },
          required: [
            "oficioNumero",
            "designadoNombre"
          ]
        }
      }
    });

    const textOutput = response.text;
    if (!textOutput) {
      throw new Error("No se pudo obtener una respuesta de análisis de Gemini");
    }

    const analyzedData = JSON.parse(textOutput);
    res.json({
      ...analyzedData,
      sourceFile: req.file.originalname,
      originalFile: originalFileData,
    });

  } catch (error: any) {
    console.warn(`[API Fallback Activated] Gemini failed to analyze ${originalName}. Executing emergency local heuristic extraction. Error details:`, error);
    
    try {
      const fallbackData = heuristicDocumentAnalysis(originalName, extractedTextForFallback, error.message || "");
      res.json({
        ...fallbackData,
        sourceFile: originalName,
        originalFile: originalFileData,
      });
    } catch (fallbackError: any) {
      console.error("Critical error in fallback analyzer:", fallbackError);
      res.status(500).json({ error: `Fallo el análisis de Gemini y también el extractor de emergencia. Detalle: ${error.message || error}` });
    }
  }
});

// Global error handler (handles multer limits and other errors)
app.use((err: any, req: any, res: any, next: any) => {
  console.error("Unhandled server error:", err);
  if (err && err.code === "LIMIT_FILE_SIZE") {
    return res.status(400).json({ error: "El archivo es demasiado grande. El límite es de 100MB." });
  }
  res.status(err?.status || 500).json({
    error: err?.message || "Ocurrió un error inesperado en el servidor"
  });
});

// Vite & Static file serving setup
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
