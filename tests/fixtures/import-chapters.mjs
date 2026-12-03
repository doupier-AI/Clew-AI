import JSZip from "jszip";
import { PDFDocument, StandardFonts } from "pdf-lib";

export const IMPORT_CHAPTER_PARAGRAPHS = [
  "Urban transport policy is moving from road capacity to accessibility. A road can carry more vehicles without giving residents better access to jobs, schools and hospitals. Evaluating a transport network therefore requires measuring door-to-door travel time, reliability and affordability for different groups. The objective is a useful opportunity within reach, rather than maximum traffic speed on one corridor.",
  "Road expansion can induce additional demand. A faster route changes travel schedules, route choice and eventually housing and employment locations. Congestion may return after a short improvement. Road investment can still remove a dangerous bottleneck, but its benefits depend on parking policy, public transport alternatives and land use. Treating expansion as a universal cure hides these conditions.",
  "Rail and bus services work best as a connected network. Rail carries large flows on busy corridors, while buses connect neighbourhoods to stations and serve trips that rail cannot reach. Timetable coordination, integrated fares and convenient transfers reduce the cost of changing modes. Parallel bus routes should be redesigned carefully because some passengers still need a direct trip and cannot easily use stairs.",
  "Walking and cycling determine whether a station is accessible in practice. A station across an unsafe highway is not nearby for a child or an older resident. Continuous footpaths, protected crossings, bicycle parking and sheltered waiting areas improve the final part of a journey. Extreme heat, heavy rain, steep slopes and disability create real limits, so a feeder service remains necessary in many places.",
  "Fare policy has distributional effects. Low fares can improve access for households with limited income, but insufficient operating funds can reduce frequency and reliability. Targeted concessions, transfer discounts and public subsidy should be evaluated together. A cheap ticket does not create equal access when peripheral neighbourhoods have poor service or when residents must pay several separate fares to reach work.",
  "Operational data can support more responsive transport. Vehicle positions and passenger counts help operators adjust dispatch, identify missed connections and detect overcrowding. These systems depend on reliable measurements and a clear operational process. Privacy protection, incomplete data and unusual events limit automated decisions. Human dispatchers need an auditable way to intervene and maintain service during outages.",
  "Coordination across institutions is essential. Transport, housing, schools and employment policy affect the same journeys but are often funded and managed separately. Shared accessibility targets can align investment, fares and service planning. Transparent funding responsibilities and public participation help resolve conflicts. Institutional consolidation alone does not guarantee good decisions, especially when local needs are ignored.",
  "A useful evaluation combines these mechanisms rather than ranking one technology as the answer. Compare accessibility for different neighbourhoods, incomes, ages and physical abilities, then inspect the causes of gaps. A successful project connects reliable services, affordable fares and a safe final connection. Results should be reviewed over time because development patterns and travel needs change after infrastructure opens.",
];

export async function importChapterFixtures() {
  const text = IMPORT_CHAPTER_PARAGRAPHS.join("\n\n");
  const markdown = `# Network and access\n\n${IMPORT_CHAPTER_PARAGRAPHS.slice(0, 4).join("\n\n")}\n\n# Operations and governance\n\n${IMPORT_CHAPTER_PARAGRAPHS.slice(4).join("\n\n")}`;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  const paragraphs = IMPORT_CHAPTER_PARAGRAPHS.flatMap((value, index) => [
    ...(index === 0 || index === 4 ? [`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${index === 0 ? "Network and access" : "Operations and governance"}</w:t></w:r></w:p>`] : []),
    `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`,
  ]).join("");
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}<w:sectPr/></w:body></w:document>`);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let index = 0; index < 4; index++) {
    const page = pdf.addPage([595, 842]);
    const lines = IMPORT_CHAPTER_PARAGRAPHS.slice(index * 2, index * 2 + 2).flatMap((paragraph) => {
      const result = []; let line = "";
      for (const word of paragraph.split(" ")) {
        if (font.widthOfTextAtSize(`${line} ${word}`, 11) > 495) { result.push(line); line = word; }
        else line = line ? `${line} ${word}` : word;
      }
      return [...result, line, ""];
    });
    page.drawText(lines.join("\n"), { x: 50, y: 790, size: 11, font, lineHeight: 17 });
  }
  return [
    { name: "chapters.txt", mimeType: "text/plain", buffer: Buffer.from(text) },
    { name: "chapters.md", mimeType: "text/markdown", buffer: Buffer.from(markdown) },
    { name: "chapters.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: await zip.generateAsync({ type: "nodebuffer" }) },
    { name: "chapters.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) },
  ];
}
