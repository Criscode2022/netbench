import { disableTool } from 'eve/tools';

/** A turn here is a few tool calls long. Keeping a list costs a model call and changes nothing in the lab. */
export default disableTool();
